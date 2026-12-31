import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { Logger } from "../classes/Logger.js";
import { dataPath } from "./paths.js";

/** Discord allows 20 reactions on a message. */
export const REACTION_ROLE_LIMIT = 20;

export interface ReactionRoleMapping {
    /** Custom emoji id, or a unicode emoji with variation selectors removed. */
    emoji: string;
    /** Passed to Discord when reacting and shown on the message. */
    display: string;
    roleId: string;
}

export interface ReactionRolePanel {
    guildId: string;
    channelId: string;
    messageId: string;
    title: string;
    mappings: ReactionRoleMapping[];
    /** False only while a post is being rolled back. Grants ignore inactive panels. */
    active: boolean;
}

function storePath(): string {
    return dataPath("reactionRoles.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function snowflake(value: unknown): string | null {
    return typeof value === "string" && /^\d{17,20}$/.test(value) ? value : null;
}

function parseMapping(value: unknown): ReactionRoleMapping | null {
    if (!isRecord(value)) return null;
    const roleId = snowflake(value.roleId);
    const emoji = typeof value.emoji === "string" ? value.emoji.trim() : "";
    const display = typeof value.display === "string" ? value.display.trim() : "";
    if (!roleId || !emoji || emoji.length > 64 || !display || display.length > 100) return null;
    return { emoji, display, roleId };
}

function parsePanel(value: unknown): ReactionRolePanel | null {
    if (!isRecord(value)) return null;
    const guildId = snowflake(value.guildId);
    const channelId = snowflake(value.channelId);
    const messageId = snowflake(value.messageId);
    const title = typeof value.title === "string" ? value.title.trim().slice(0, 256) : "";
    if (!guildId || !channelId || !messageId || !title || !Array.isArray(value.mappings)) return null;

    const mappings: ReactionRoleMapping[] = [];
    for (const entry of value.mappings) {
        const mapping = parseMapping(entry);
        if (mapping) mappings.push(mapping);
    }
    if (mappings.length === 0 || mappings.length > REACTION_ROLE_LIMIT) return null;

    return {
        guildId,
        channelId,
        messageId,
        title,
        mappings,
        active: value.active !== false,
    };
}

function clonePanel(panel: ReactionRolePanel): ReactionRolePanel {
    return {
        guildId: panel.guildId,
        channelId: panel.channelId,
        messageId: panel.messageId,
        title: panel.title,
        active: panel.active,
        mappings: panel.mappings.map((mapping) => ({
            emoji: mapping.emoji,
            display: mapping.display,
            roleId: mapping.roleId,
        })),
    };
}

let loaded = false;
let storedPanels: ReactionRolePanel[] = [];
const byMessageId = new Map<string, ReactionRolePanel>();

function ensureLoaded(): void {
    if (loaded) return;
    loaded = true;
    storedPanels = [];
    byMessageId.clear();

    const path = storePath();
    if (!existsSync(path)) return;

    try {
        const raw = readFileSync(path, "utf8").trim();
        if (!raw) return;
        const parsed = JSON.parse(raw) as { panels?: unknown };
        if (!Array.isArray(parsed.panels)) return;
        for (const entry of parsed.panels) {
            const panel = parsePanel(entry);
            if (!panel) continue;
            storedPanels.push(panel);
            byMessageId.set(panel.messageId, panel);
        }
    } catch (err) {
        Logger.logError("ReactionRole", err);
        storedPanels = [];
        byMessageId.clear();
    }
}

function persist(): void {
    const path = storePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ panels: storedPanels }, null, 2), "utf8");
}

export function reactionEmojiKey(emoji: { id: string | null; name: string | null }): string | null {
    if (emoji.id) return emoji.id;
    if (!emoji.name) return null;
    const key = emoji.name.replace(/\uFE0F/g, "");
    return key || null;
}

export function listReactionRolePanels(guildId: string): ReactionRolePanel[] {
    ensureLoaded();
    return storedPanels.filter((panel) => panel.guildId === guildId).map(clonePanel);
}

export function getReactionRolePanel(messageId: string): ReactionRolePanel | null {
    ensureLoaded();
    const panel = byMessageId.get(messageId);
    return panel ? clonePanel(panel) : null;
}

export function saveReactionRolePanel(panel: ReactionRolePanel): void {
    ensureLoaded();
    const copy = clonePanel(panel);
    const index = storedPanels.findIndex((entry) => entry.messageId === copy.messageId);
    if (index === -1) storedPanels.push(copy);
    else storedPanels[index] = copy;
    byMessageId.set(copy.messageId, copy);
    persist();
}

/** Returns how many panels were removed. Unknown ids are ignored and do not rewrite the file. */
export function deleteReactionRolePanels(messageIds: Iterable<string>): number {
    ensureLoaded();
    let removed = 0;
    for (const messageId of messageIds) {
        if (!byMessageId.has(messageId)) continue;
        byMessageId.delete(messageId);
        removed += 1;
    }
    if (removed === 0) return 0;
    storedPanels = storedPanels.filter((panel) => byMessageId.has(panel.messageId));
    persist();
    return removed;
}
