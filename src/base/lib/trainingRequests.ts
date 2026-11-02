import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { EmbedBuilder, TextChannel, type Client } from "discord.js";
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

export async function findSiteUser(discordId: string): Promise<{ id: string; playerName: string | null } | null> {
    const byDiscord = await prisma.user.findUnique({
        where: { discordId },
        select: { id: true, bd_core: { select: { Playername: true } } },
    });
    if (byDiscord) {
        return { id: byDiscord.id, playerName: byDiscord.bd_core?.Playername ?? null };
    }

    const account = await prisma.account.findUnique({
        where: { providerAccountId: discordId },
        select: { User: { select: { id: true, bd_core: { select: { Playername: true } } } } },
    });
    if (!account?.User) return null;
    return { id: account.User.id, playerName: account.User.bd_core?.Playername ?? null };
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
    getS3Channel(): Promise<TextChannel | null>;
};

export async function resolveS3Channel(client: ChannelClient): Promise<TextChannel | null> {
    const configured = await client.getS3Channel();
    if (configured) return configured;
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

/** Website notify sends only the saved row id. Discord text comes from `bd_f_training`. */
export function parseTrainingNoticeId(body: unknown): { ok: true; id: string } | { ok: false; error: string } {
    if (typeof body !== "object" || body === null) {
        return { ok: false, error: "Expected a JSON object." };
    }
    const id = readString((body as { id?: unknown }).id, 64);
    if (!id) return { ok: false, error: "Missing or invalid training request id." };
    return { ok: true, id };
}

export function ticketCenterChannelId(): string {
    try {
        const configured = ConfigLoader.getConfig().channels.ticketCenter.trim();
        if (configured) return configured;
    } catch {
        // Config is not loaded yet; the built-in Ticket Center id still posts the panel.
    }
    return TICKET_CENTER_CHANNEL_ID;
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
    return resolve(process.cwd(), "data", "training-request-notified.json");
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

/** One open request per Discord user per kind, and one new request per kind per hour. */
export async function submissionGate(discordId: string, kind: TrainingKind): Promise<SubmissionGate> {
    const open = await prisma.bd_f_training.findFirst({
        where: { discordId, kind, status: "OPEN" },
        orderBy: { createdAt: "desc" },
        select: { id: true },
    });
    if (open) {
        if (!hasNotified(open.id)) return { action: "retry", id: open.id };
        return {
            action: "deny",
            message: "You already have an open request of this type. Wait for trainers to close it before sending another.",
        };
    }

    const recent = await prisma.bd_f_training.findFirst({
        where: { discordId, kind, createdAt: { gte: new Date(Date.now() - SUBMIT_COOLDOWN_MS) } },
        select: { id: true },
    });
    if (recent) {
        return { action: "deny", message: "You can submit one request of this type per hour." };
    }
    return { action: "create" };
}

/**
 * Same member-lockdown rule as the website: active lockdown with member access blocked
 * stops linked site members unless they hold CMDMOD, ADMIN, or SUPADMIN.
 * Missing lockdown table does not block Discord. Unlinked Discord users have no site role.
 */
export async function trainingLockdownMessage(discordId: string): Promise<string | null> {
    let row: {
        enabled: boolean;
        blockMemberAccess: boolean;
        dateStart: Date | null;
        dateEnd: Date | null;
    } | undefined;
    try {
        const rows = await prisma.$queryRaw<Array<{
            enabled: boolean;
            blockMemberAccess: boolean;
            dateStart: Date | null;
            dateEnd: Date | null;
        }>>`
            SELECT enabled, "blockMemberAccess", "dateStart", "dateEnd"
            FROM bd_site_lockdown
            WHERE id = 1
        `;
        row = rows[0];
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/bd_site_lockdown|does not exist|P2021/i.test(msg)) return null;
        throw err;
    }
    if (!row?.enabled || !row.blockMemberAccess) return null;
    const now = new Date();
    if (row.dateStart && now < new Date(row.dateStart)) return null;
    if (row.dateEnd && now > new Date(row.dateEnd)) return null;

    const linked = await findSiteUser(discordId);
    if (!linked) return null;
    const user = await prisma.user.findUnique({
        where: { id: linked.id },
        select: { role: true },
    });
    const roles = user?.role ?? [];
    if (roles.some((role) => LOCKDOWN_BYPASS_ROLES.has(role))) return null;
    if (!roles.some((role) => LOCKDOWN_MEMBER_ROLES.has(role))) return null;
    return "Site is in lockdown — you cannot submit a training request right now.";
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
export async function deliverTrainingNotice(channel: TextChannel, id: string): Promise<TrainingDelivery> {
    const row = await prisma.bd_f_training.findUnique({ where: { id } });
    if (!row) return "missing";
    if (hasNotified(id) || notifyInFlight.has(id)) return "duplicate";
    if (!isTrainingKind(row.kind) || (row.source !== "SITE" && row.source !== "DISCORD")) {
        throw new Error("Stored training request is incomplete.");
    }

    notifyInFlight.add(id);
    try {
        await postTrainingRequestNotice(channel, noticeFromRow(row));
        markNotified(id);
        return "sent";
    } finally {
        notifyInFlight.delete(id);
    }
}
