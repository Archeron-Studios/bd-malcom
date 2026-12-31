import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { dataPath } from "./paths.js";
import { Prisma } from "@prisma/client";
import { DiscordAPIError, EmbedBuilder, TextChannel, type Client } from "discord.js";
import { ConfigLoader } from "../classes/ConfigLoader.js";
import prisma from "../classes/Database.js";

/** Used when `channels.ticketCenter` is empty. */
export const TICKET_CENTER_CHANNEL_ID = "1280227077739511808";
export const S3_TRAINING_CHANNEL_ID = "1066559756820566058";

export const TRAINER_ROLE_IDS = {
    MOS: "1277105243590754461",
    UNIT: "1250915207220559932",
    STAFF: "1277106603501420586",
} as const;

/** Keep aligned with the site `TRAINED_MOS` list. Custom MOS rows are merged from `bd_mos`. */
const BUILTIN_TRAINABLE_MOS = [
    "Rifleman",
    "Demolitions Specialist",
    "Rocket Jockey",
    "Autorifleman",
    "Breacher",
    "Grenadier",
    "Medic",
    "Sniper",
    "Mortar",
    "Heavy Gunner",
    "Force Recon",
    "Vehicle Crewman",
    "Pelican Qualification",
    "Falcon Qualification",
    "Hornet Qualification",
    "Sparrowhawk Qualification",
    "Pioneer",
    "Bullfrog",
    "RTO",
    "BCT",
] as const;

/** Labels match the website staff training form. */
export const STAFF_SUBJECTS = [
    { value: "S1", label: "S1 Development" },
    { value: "S2", label: "S2 Recruitment" },
    { value: "S3", label: "S3 Training" },
    { value: "S4", label: "S4 Operations" },
    { value: "S5", label: "S5 Media" },
] as const;

export const TRAINING_KIND_LABELS = {
    MOS: "MOS Training",
    STAFF: "Staff Training",
    UNIT: "Unit / Personal Training",
} as const;

export type TrainingKind = keyof typeof TRAINING_KIND_LABELS;
export type TrainingSource = "SITE" | "DISCORD";

export type TrainingNotice = {
    id: string;
    kind: TrainingKind;
    subject: string;
    playerName: string;
    discordId: string | null;
    preferredWhen: string | null;
    details: string;
    source: TrainingSource;
};

const DISCORD_USER_ID = /^\d{17,20}$/;

export function isTrainingKind(value: string): value is TrainingKind {
    return value === "MOS" || value === "STAFF" || value === "UNIT";
}

export function mergeMosNames(custom: readonly string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const name of [...BUILTIN_TRAINABLE_MOS, ...custom]) {
        const trimmed = name.trim();
        const key = trimmed.toLowerCase();
        if (!trimmed || seen.has(key)) continue;
        seen.add(key);
        out.push(trimmed);
    }
    return out;
}

export async function listTrainableMos(): Promise<string[]> {
    try {
        const rows = await prisma.$queryRaw<Array<{ name: string }>>`
            SELECT name FROM "bd_mos" WHERE trainable = true ORDER BY "sortOrder" ASC, name ASC
        `;
        return mergeMosNames(rows.map((row) => row.name));
    } catch {
        return mergeMosNames([]);
    }
}

type DbClient = Prisma.TransactionClient | typeof prisma;

export type LinkedSiteUser = {
    id: string;
    playerName: string | null;
    role: string[];
};

function isPermissionDenied(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return /42501|permission denied/i.test(msg);
}

async function findLinkedSiteUser(db: DbClient, discordId: string): Promise<LinkedSiteUser | null> {
    const byDiscord = await db.user.findUnique({
        where: { discordId },
        select: { id: true, role: true, bd_core: { select: { Playername: true } } },
    });
    if (byDiscord) {
        return { id: byDiscord.id, playerName: byDiscord.bd_core?.Playername ?? null, role: byDiscord.role ?? [] };
    }

    // The bot role can read User, not Account. A denied Account lookup must not abort the request.
    try {
        const account = await db.account.findUnique({
            where: { providerAccountId: discordId },
            select: { User: { select: { id: true, role: true, bd_core: { select: { Playername: true } } } } },
        });
        if (!account?.User) return null;
        return {
            id: account.User.id,
            playerName: account.User.bd_core?.Playername ?? null,
            role: account.User.role ?? [],
        };
    } catch (err) {
        if (isPermissionDenied(err)) return null;
        throw err;
    }
}

export async function findSiteUser(discordId: string): Promise<LinkedSiteUser | null> {
    return findLinkedSiteUser(prisma, discordId);
}

export async function insertTrainingRequest(input: {
    userId: string | null;
    discordId: string;
    playerName: string;
    kind: TrainingKind;
    subject: string;
    preferredWhen: string | null;
    details: string;
}): Promise<{ id: string }> {
    return prisma.bd_f_training.create({
        data: {
            userId: input.userId,
            discordId: input.discordId,
            playerName: input.playerName,
            kind: input.kind,
            subject: input.subject,
            preferredWhen: input.preferredWhen,
            details: input.details,
            source: "DISCORD",
        },
        select: { id: true },
    });
}

type ChannelClient = Pick<Client, "channels"> & {
    getS3Channel(guildId?: string): Promise<TextChannel | null>;
};

export async function resolveS3Channel(client: ChannelClient, guildId?: string): Promise<TextChannel | null> {
    const configured = await client.getS3Channel(guildId);
    if (configured) return configured;
    if (ConfigLoader.isManaged()) return null;
    const fetched = await client.channels.fetch(S3_TRAINING_CHANNEL_ID).catch(() => null);
    return fetched instanceof TextChannel ? fetched : null;
}

function oneLine(value: string, max: number): string {
    const cleaned = value.replace(/\s+/g, " ").trim();
    if (cleaned.length <= max) return cleaned;
    return `${cleaned.slice(0, max - 1)}…`;
}

export async function postTrainingRequestNotice(channel: TextChannel, notice: TrainingNotice): Promise<void> {
    const roleId = TRAINER_ROLE_IDS[notice.kind];
    const fromName = oneLine(notice.playerName, 80) || "Unknown";
    const from = notice.discordId && DISCORD_USER_ID.test(notice.discordId)
        ? `<@${notice.discordId}> (${fromName})`
        : fromName;

    const embed = new EmbedBuilder()
        .setTitle(`${TRAINING_KIND_LABELS[notice.kind]} request`)
        .setColor(0xc4a35a)
        .addFields(
            { name: "From", value: from.slice(0, 1024) },
            { name: "Subject", value: oneLine(notice.subject, 200) || "—" },
            { name: "Preferred", value: notice.preferredWhen?.trim() ? oneLine(notice.preferredWhen, 200) : "—" },
            { name: "Details", value: notice.details.trim().slice(0, 1000) || "—" },
            { name: "Source", value: notice.source === "DISCORD" ? "Discord" : "Site" },
        )
        .setFooter({ text: `Request ${notice.id}` })
        .setTimestamp(new Date());

    await channel.send({
        content: `<@&${roleId}>`,
        allowedMentions: { parse: [], roles: [roleId] },
        embeds: [embed],
    });
}

function readString(value: unknown, max: number): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max) return null;
    return trimmed;
}

const DISCORD_SNOWFLAKE = /^\d{17,20}$/;
const DM_CONTENT_LIMIT = 2000;

/** Website message DMs send the recipient and the text. Status changes do not use this. */
export function parseTrainingDm(
    body: unknown,
): { ok: true; discordId: string; content: string } | { ok: false; error: string } {
    if (typeof body !== "object" || body === null) {
        return { ok: false, error: "Expected a JSON object." };
    }
    const record = body as { discordId?: unknown; content?: unknown };
    const discordId = readString(record.discordId, 20);
    const content = readString(record.content, DM_CONTENT_LIMIT);
    if (!discordId || !DISCORD_SNOWFLAKE.test(discordId)) {
        return { ok: false, error: "Missing or invalid Discord user id." };
    }
    if (!content) return { ok: false, error: "Missing or invalid message." };
    return { ok: true, discordId, content };
}

export type TrainingDmDelivery = "sent" | "closed" | "missing";

/** Sends one direct message. A closed inbox is not an error. */
export async function deliverTrainingDm(
    client: Client,
    discordId: string,
    content: string,
): Promise<TrainingDmDelivery> {
    let user;
    try {
        user = await client.users.fetch(discordId);
    } catch (error) {
        if (error instanceof DiscordAPIError && error.code === 10013) return "missing";
        throw error;
    }

    try {
        await user.send({ content, allowedMentions: { parse: [] } });
        return "sent";
    } catch (error) {
        if (error instanceof DiscordAPIError && error.code === 50007) return "closed";
        throw error;
    }
}

/** Website notify sends only the saved row id. Discord text comes from `bd_f_training`. */
export function parseTrainingNoticeId(body: unknown): { ok: true; id: string } | { ok: false; error: string } {
    if (typeof body !== "object" || body === null) {
        return { ok: false, error: "Expected a JSON object." };
    }
    const id = readString((body as { id?: unknown }).id, 64);
    if (!id) return { ok: false, error: "Missing or invalid training request id." };
    return { ok: true, id };
}

export function ticketCenterChannelId(guildId?: string | null): string {
    try {
        const config = guildId ? ConfigLoader.configForGuild(guildId) : ConfigLoader.getConfig();
        const configured = config?.channels.ticketCenter.trim() ?? "";
        if (configured) return configured;
        if (ConfigLoader.isManaged()) return "";
    } catch {
        // Config is not loaded yet; the built-in Ticket Center id still posts the panel.
    }
    return ConfigLoader.isManaged() ? "" : TICKET_CENTER_CHANNEL_ID;
}

const SUBMIT_COOLDOWN_MS = 60 * 60 * 1000;
const NOTIFIED_ID_LIMIT = 2000;

/**
 * Which request ids this bot has already pinged. Kept on disk so a retry does not
 * ping twice, without adding a column to the shared database. bd-web owns that schema.
 */
const notifiedIds = new Set<string>();
const notifyInFlight = new Set<string>();
let notifiedLoaded = false;

function notifiedPath(): string {
    return dataPath("training-request-notified.json");
}

function loadNotifiedIds(): Set<string> {
    if (notifiedLoaded) return notifiedIds;
    notifiedLoaded = true;
    try {
        const path = notifiedPath();
        if (!existsSync(path)) return notifiedIds;
        const parsed = JSON.parse(readFileSync(path, "utf8")) as { ids?: unknown };
        if (!Array.isArray(parsed.ids)) return notifiedIds;
        for (const id of parsed.ids) {
            if (typeof id === "string" && id.trim()) notifiedIds.add(id.trim());
        }
    } catch {
        // A missing or unreadable file means this process has no ping history yet.
    }
    return notifiedIds;
}

function hasNotified(id: string): boolean {
    return loadNotifiedIds().has(id);
}

function persistNotifiedIds(): void {
    const ids = [...loadNotifiedIds()].slice(-NOTIFIED_ID_LIMIT);
    notifiedIds.clear();
    for (const id of ids) notifiedIds.add(id);
    const path = notifiedPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ids }, null, 2), "utf8");
}

function markNotified(id: string): void {
    loadNotifiedIds().add(id);
    persistNotifiedIds();
}

const LOCKDOWN_BYPASS_ROLES = new Set(["CMDMOD", "ADMIN", "SUPADMIN"]);
const LOCKDOWN_MEMBER_ROLES = new Set(["MEMBER", "NCO", "S1", "S2", "S3", "S4", "S5"]);

export type SubmissionGate =
    | { action: "create" }
    | { action: "retry"; id: string }
    | { action: "deny"; message: string };

type GateRow = { id: string; status: string; createdAt: Date };

function gateFromRows(rows: GateRow[]): SubmissionGate {
    const open = rows.find((row) => row.status === "OPEN");
    if (open) {
        if (!hasNotified(open.id)) return { action: "retry", id: open.id };
        return {
            action: "deny",
            message: "You already have an open request of this type. Wait for trainers to close it before sending another.",
        };
    }

    const cutoff = Date.now() - SUBMIT_COOLDOWN_MS;
    if (rows.some((row) => row.createdAt.getTime() >= cutoff)) {
        return { action: "deny", message: "You can submit one request of this type per hour." };
    }
    return { action: "create" };
}

async function loadGateRows(db: DbClient, discordId: string, kind: TrainingKind): Promise<GateRow[]> {
    return db.bd_f_training.findMany({
        where: {
            discordId,
            kind,
            OR: [{ status: "OPEN" }, { createdAt: { gte: new Date(Date.now() - SUBMIT_COOLDOWN_MS) } }],
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true, createdAt: true },
    });
}

/** One open request per Discord user per kind, and one new request per kind per hour. */
export async function submissionGate(discordId: string, kind: TrainingKind): Promise<SubmissionGate> {
    return gateFromRows(await loadGateRows(prisma, discordId, kind));
}

type LockdownRow = {
    enabled: boolean;
    blockMemberAccess: boolean;
    dateStart: Date | null;
    dateEnd: Date | null;
};

function lockdownDenial(row: LockdownRow | undefined, linked: LinkedSiteUser | null): string | null {
    if (!row?.enabled || !row.blockMemberAccess) return null;
    const now = new Date();
    if (row.dateStart && now < new Date(row.dateStart)) return null;
    if (row.dateEnd && now > new Date(row.dateEnd)) return null;
    if (!linked) return null;
    const roles = linked.role ?? [];
    if (roles.some((role) => LOCKDOWN_BYPASS_ROLES.has(role))) return null;
    if (!roles.some((role) => LOCKDOWN_MEMBER_ROLES.has(role))) return null;
    return "Site is in lockdown — you cannot submit a training request right now.";
}

async function readLockdownRow(db: DbClient): Promise<LockdownRow | undefined> {
    const registered = await db.$queryRaw<Array<{ reg: string | null }>>`
        SELECT to_regclass('bd_site_lockdown')::text AS reg
    `;
    if (!registered[0]?.reg) return undefined;
    try {
        const rows = await db.$queryRaw<LockdownRow[]>`
            SELECT enabled, "blockMemberAccess", "dateStart", "dateEnd"
            FROM bd_site_lockdown
            WHERE id = 1
        `;
        return rows[0];
    } catch (err) {
        if (isPermissionDenied(err)) return undefined;
        throw err;
    }
}

/**
 * Same member-lockdown rule as the website: active lockdown with member access blocked
 * stops linked site members unless they hold CMDMOD, ADMIN, or SUPADMIN.
 * Missing lockdown table does not block Discord. Unlinked Discord users have no site role.
 */
export async function trainingLockdownMessage(discordId: string): Promise<string | null> {
    try {
        const row = await readLockdownRow(prisma);
        if (!row?.enabled || !row.blockMemberAccess) return null;
        const linked = await findLinkedSiteUser(prisma, discordId);
        return lockdownDenial(row, linked);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/bd_site_lockdown|does not exist|P2021/i.test(msg)) return null;
        throw err;
    }
}

export type TrainingSubmission =
    | { action: "deny"; message: string }
    | { action: "retry"; id: string }
    | { action: "created"; id: string; notice: TrainingNotice };

/**
 * The linked user and lockdown are read before the insert transaction.
 * A denied Account or lockdown read must not abort that transaction.
 * The open-request gate and the insert still commit together.
 * The Discord trainer ping stays outside this transaction.
 */
export async function submitTrainingRequest(input: {
    discordId: string;
    fallbackName: string;
    kind: TrainingKind;
    subject: string;
    preferredWhen: string | null;
    details: string;
}): Promise<TrainingSubmission> {
    const linked = await findLinkedSiteUser(prisma, input.discordId);
    const lockdown = lockdownDenial(await readLockdownRow(prisma), linked);
    if (lockdown) return { action: "deny", message: lockdown };

    return prisma.$transaction(async (tx) => {
        const gate = gateFromRows(await loadGateRows(tx, input.discordId, input.kind));
        if (gate.action === "deny") return gate;
        if (gate.action === "retry") return gate;

        const created = await tx.bd_f_training.create({
            data: {
                userId: linked?.id ?? null,
                discordId: input.discordId,
                playerName: linked?.playerName?.trim() || input.fallbackName,
                kind: input.kind,
                subject: input.subject,
                preferredWhen: input.preferredWhen,
                details: input.details,
                source: "DISCORD",
            },
            select: { id: true },
        });
        return {
            action: "created",
            id: created.id,
            notice: {
                id: created.id,
                kind: input.kind,
                subject: input.subject,
                playerName: linked?.playerName?.trim() || input.fallbackName,
                discordId: DISCORD_USER_ID.test(input.discordId) ? input.discordId : null,
                preferredWhen: input.preferredWhen,
                details: input.details,
                source: "DISCORD",
            },
        };
    });
}

function noticeFromRow(row: {
    id: string;
    kind: TrainingKind;
    subject: string;
    playerName: string | null;
    discordId: string | null;
    preferredWhen: string | null;
    details: string;
    source: TrainingSource;
}): TrainingNotice {
    const discordId = row.discordId && DISCORD_USER_ID.test(row.discordId) ? row.discordId : null;
    return {
        id: row.id,
        kind: row.kind,
        subject: row.subject,
        playerName: row.playerName?.trim() || "Unknown",
        discordId,
        preferredWhen: row.preferredWhen,
        details: row.details,
        source: row.source,
    };
}

export type TrainingDelivery = "sent" | "duplicate" | "missing";

/**
 * Posts the saved row once. A second call for the same id does not ping again.
 * Ping history stays in a local file. This does not write a new column on `bd_f_training`.
 */
export async function deliverTrainingNotice(
    channel: TextChannel,
    id: string,
    preloaded?: TrainingNotice,
): Promise<TrainingDelivery> {
    if (hasNotified(id) || notifyInFlight.has(id)) return "duplicate";

    let notice = preloaded?.id === id ? preloaded : undefined;
    if (!notice) {
        const row = await prisma.bd_f_training.findUnique({ where: { id } });
        if (!row) return "missing";
        if (!isTrainingKind(row.kind) || (row.source !== "SITE" && row.source !== "DISCORD")) {
            throw new Error("Stored training request is incomplete.");
        }
        notice = noticeFromRow(row);
    }

    notifyInFlight.add(id);
    try {
        await postTrainingRequestNotice(channel, notice);
        markNotified(id);
        return "sent";
    } finally {
        notifyInFlight.delete(id);
    }
}
