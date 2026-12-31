import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { dataPath } from "./paths.js";
import type { Client } from "discord.js";
import prisma from "../classes/Database.js";
import { deliverTrainingDm } from "./trainingRequests.js";

const ZONE = "America/New_York";
const DAY_MS = 24 * 60 * 60 * 1000;
const DISCORD_SNOWFLAKE = /^\d{17,20}$/;
const NOTIFIED_LIMIT = 2000;

const notifiedKeys = new Set<string>();
let notifiedLoaded = false;

function easternDay(date: Date): string {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(date);
}

function notifiedPath(): string {
    return dataPath("eloa-return-notified.json");
}

function loadNotified(): Set<string> {
    if (notifiedLoaded) return notifiedKeys;
    notifiedLoaded = true;
    try {
        const path = notifiedPath();
        if (!existsSync(path)) return notifiedKeys;
        const parsed = JSON.parse(readFileSync(path, "utf8")) as { keys?: unknown };
        if (!Array.isArray(parsed.keys)) return notifiedKeys;
        for (const key of parsed.keys) {
            if (typeof key === "string" && key.trim()) notifiedKeys.add(key.trim());
        }
    } catch {
        // A missing file means no return DMs have been sent from this machine yet.
    }
    return notifiedKeys;
}

function remember(key: string): void {
    const keys = [...loadNotified(), key].slice(-NOTIFIED_LIMIT);
    notifiedKeys.clear();
    for (const item of keys) notifiedKeys.add(item);
    const path = notifiedPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ keys }, null, 2), "utf8");
}

function discordIdOf(user: {
    discordId: string | null;
    Account: { providerAccountId: string }[];
    bd_core: { DiscordID: string } | null;
}): string | null {
    const candidates = [user.discordId, user.Account[0]?.providerAccountId, user.bd_core?.DiscordID];
    for (const value of candidates) {
        const trimmed = value?.trim();
        if (trimmed && DISCORD_SNOWFLAKE.test(trimmed)) return trimmed;
    }
    return null;
}

/** DMs the member once on the Eastern calendar day their ELOA ends. */
export async function sendEloaReturnNotices(client: Client): Promise<void> {
    const now = new Date();
    const today = easternDay(now);
    const rows = await prisma.bd_f_eloa.findMany({
        where: {
            dateEnd: {
                gte: new Date(now.getTime() - 2 * DAY_MS),
                lte: new Date(now.getTime() + 2 * DAY_MS),
            },
        },
        select: {
            id: true,
            dateEnd: true,
            User: {
                select: {
                    discordId: true,
                    Account: {
                        where: { provider: "discord" },
                        select: { providerAccountId: true },
                        take: 1,
                    },
                    bd_core: { select: { DiscordID: true } },
                },
            },
        },
    });

    for (const row of rows) {
        if (!row.dateEnd || easternDay(row.dateEnd) !== today) continue;
        const key = `${row.id}:${today}`;
        if (loadNotified().has(key)) continue;

        const discordId = discordIdOf(row.User);
        if (!discordId) {
            console.warn(`[EloaReturn] No Discord id for ELOA ${row.id}.`);
            continue;
        }

        const delivery = await deliverTrainingDm(
            client,
            discordId,
            "**Your ELOA is over**\n\nWe'll see you soon!",
        );
        if (delivery === "missing") {
            console.warn(`[EloaReturn] Discord user was not found for ELOA ${row.id}.`);
            continue;
        }
        remember(key);
        if (delivery === "closed") {
            console.warn(`[EloaReturn] Inbox closed for ELOA ${row.id}.`);
            continue;
        }
        console.log(`[EloaReturn] Sent return DM for ELOA ${row.id}.`);
    }
}
