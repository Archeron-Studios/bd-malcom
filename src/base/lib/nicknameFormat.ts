import { RANK_LABEL_TO_ABBR, resolveRankAbbrev } from "./rankAbbreviations.js";

export const DISCORD_NICKNAME_MAX_LENGTH = 32;

const DEFAULT_TEMPLATE = "{rankAbbr}. {playerName}";

/** ZWSP / ZWJ / BOM — often pasted from web and can break layout or length checks. */
const ZERO_WIDTH_LIKE = /[\u200B-\u200D\uFEFF]/g;

export function sanitizeNicknameSegment(s: string): string {
    return s
        .normalize("NFC")
        .replace(ZERO_WIDTH_LIKE, "")
        .replace(/[\u0000-\u001F\u007F]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

/** Compare Discord's current nickname to a target without useless churn from NFC / ZWSP differences. */
export function nicknamesAreEqual(current: string | null | undefined, desired: string): boolean {
    return sanitizeNicknameSegment(current ?? "") === sanitizeNicknameSegment(desired);
}

export function renderNicknameTemplate(template: string, rankAbbr: string, playerName: string): string {
    return template.replaceAll("{rankAbbr}", rankAbbr).replaceAll("{playerName}", playerName);
}

/**
 * Fits the composed nickname to Discord's 32-character limit by shortening `playerName`, then `rankAbbr`, then hard-clipping.
 */
export function clampDiscordNickname(
    template: string,
    rankAbbrRaw: string,
    playerNameRaw: string,
): string {
    let rankAbbr = sanitizeNicknameSegment(rankAbbrRaw);
    let playerName = sanitizeNicknameSegment(playerNameRaw);
    if (!playerName) {
        return "";
    }
    for (let guard = 0; guard < 256; guard++) {
        const rendered = renderNicknameTemplate(template, rankAbbr, playerName);
        const s = sanitizeNicknameSegment(rendered);
        if (s.length === 0) {
            return "";
        }
        if (s.length <= DISCORD_NICKNAME_MAX_LENGTH) {
            return s;
        }
        if (playerName.length > 1) {
            playerName = playerName.slice(0, playerName.length - 1).trimEnd();
            continue;
        }
        if (rankAbbr.length > 0) {
            rankAbbr = rankAbbr.slice(0, rankAbbr.length - 1).trimEnd();
            continue;
        }
        return s.slice(0, DISCORD_NICKNAME_MAX_LENGTH).trimEnd();
    }
    return sanitizeNicknameSegment(renderNicknameTemplate(template, rankAbbr, playerName)).slice(
        0,
        DISCORD_NICKNAME_MAX_LENGTH,
    );
}

export interface BuildNicknameInput {
    rankLabel: string | null | undefined;
    playerName: string | null | undefined;
    template?: string | null;
    rankAbbrevOverrides?: Record<string, string> | undefined;
}

/** Player name only, clamped to Discord's nickname limit. Null when the name is empty. */
export function buildRanklessNickname(playerName: string | null | undefined): string | null {
    const player = sanitizeNicknameSegment(playerName ?? "");
    if (!player) {
        return null;
    }
    if (player.length <= DISCORD_NICKNAME_MAX_LENGTH) {
        return player;
    }
    const clipped = player.slice(0, DISCORD_NICKNAME_MAX_LENGTH).trimEnd();
    return clipped.length > 0 ? clipped : null;
}

/**
 * Removes a leading rank abbreviation (`Cpl. Jane Doe` → `Jane Doe`).
 * Matches built-in abbreviations plus any nickname override values, longest first.
 * Returns null when no known rank prefix is present.
 */
export function stripRankPrefixFromNickname(
    nickname: string | null | undefined,
    extraAbbreviations?: Record<string, string>,
): string | null {
    const current = sanitizeNicknameSegment(nickname ?? "");
    if (!current) {
        return null;
    }

    const abbreviations = new Set<string>(Object.values(RANK_LABEL_TO_ABBR));
    if (extraAbbreviations) {
        for (const value of Object.values(extraAbbreviations)) {
            const trimmed = sanitizeNicknameSegment(value);
            if (trimmed) {
                abbreviations.add(trimmed);
            }
        }
    }

    const ordered = [...abbreviations].sort((a, b) => b.length - a.length);
    const lower = current.toLowerCase();
    for (const abbr of ordered) {
        const prefixBase = abbr.toLowerCase();
        const candidates = [`${prefixBase}. `, `${prefixBase}.`, `${prefixBase} `];
        for (const prefix of candidates) {
            if (!lower.startsWith(prefix)) {
                continue;
            }
            return buildRanklessNickname(current.slice(prefix.length));
        }
    }
    return null;
}

/** Returns null if `playerName` is missing after trim — caller should skip Discord nickname updates. */
export function buildDesiredNickname(input: BuildNicknameInput): string | null {
    const player = sanitizeNicknameSegment(input.playerName ?? "");
    if (!player) {
        return null;
    }
    const rawT = input.template?.trim();
    const template = rawT && rawT.length > 0 ? rawT : DEFAULT_TEMPLATE;
    const rankAbbr = resolveRankAbbrev(input.rankLabel, input.rankAbbrevOverrides);
    const nick = clampDiscordNickname(template, rankAbbr, player);
    return nick.length > 0 ? nick : null;
}
