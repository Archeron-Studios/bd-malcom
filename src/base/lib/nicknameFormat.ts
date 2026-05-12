import { resolveRankAbbrev } from "./rankAbbreviations.js";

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
