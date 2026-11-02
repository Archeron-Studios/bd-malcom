import { EmbedBuilder, TextChannel, type Client } from "discord.js";
import prisma from "../classes/Database.js";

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
            { name: "Source", value: notice.source === "DISCORD" ? "Discord" : "Website" },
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

export function parseTrainingNotice(body: unknown): { ok: true; notice: TrainingNotice } | { ok: false; error: string } {
    if (typeof body !== "object" || body === null) {
        return { ok: false, error: "Expected a JSON object." };
    }
    const record = body as Record<string, unknown>;
    const id = readString(record.id, 64);
    const kindRaw = readString(record.kind, 16);
    const subject = readString(record.subject, 80);
    const playerName = readString(record.playerName, 100);
    const details = typeof record.details === "string" ? record.details.trim() : "";
    const sourceRaw = readString(record.source, 16);
    if (!id || !kindRaw || !isTrainingKind(kindRaw) || !subject || !playerName || !sourceRaw) {
        return { ok: false, error: "Missing or invalid training notice fields." };
    }
    if (sourceRaw !== "SITE" && sourceRaw !== "DISCORD") {
        return { ok: false, error: "source must be SITE or DISCORD." };
    }
    if (details.length < 5 || details.length > 1000) {
        return { ok: false, error: "details must be between 5 and 1000 characters." };
    }

    const preferredRaw = record.preferredWhen;
    let preferredWhen: string | null = null;
    if (typeof preferredRaw === "string" && preferredRaw.trim()) {
        if (preferredRaw.trim().length > 80) {
            return { ok: false, error: "preferredWhen must be 80 characters or fewer." };
        }
        preferredWhen = preferredRaw.trim();
    }

    const discordRaw = record.discordId;
    const discordId = typeof discordRaw === "string" && DISCORD_USER_ID.test(discordRaw.trim())
        ? discordRaw.trim()
        : null;

    return {
        ok: true,
        notice: {
            id,
            kind: kindRaw,
            subject,
            playerName,
            discordId,
            preferredWhen,
            details,
            source: sourceRaw,
        },
    };
}
