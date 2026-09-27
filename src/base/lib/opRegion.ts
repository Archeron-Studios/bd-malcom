import type { IConfig } from "../interfaces/iConfig.js";

/** Community op region. NA announcements use Alpha Company; EU announcements use Bravo Company. */
export type OpRegion = "EU" | "NA";

export const COMPANY_LABEL_BY_REGION: Record<OpRegion, string> = {
    EU: "Bravo Company",
    NA: "Alpha Company",
};

export function resolveOpRegion(event: {
    timezone?: string | null;
    serverName?: string | null;
}): OpRegion | null {
    return normalizeRegionToken(event.timezone) ?? normalizeRegionToken(event.serverName);
}

function normalizeRegionToken(raw: string | null | undefined): OpRegion | null {
    if (!raw?.trim()) return null;
    const value = raw.trim().toUpperCase();
    if (value === "EU" || value === "NA") return value;
    if (/\bEU\b/.test(value) && !/\bNA\b/.test(value)) return "EU";
    if (/\bNA\b/.test(value) && !/\bEU\b/.test(value)) return "NA";
    return null;
}

/** Region channel when set, otherwise the shared announcements channel (then legacy mainop). */
export function announcementsChannelIdForRegion(config: IConfig, region: OpRegion | null): string {
    if (region === "EU" && config.channels.announcementsEu.trim()) {
        return config.channels.announcementsEu.trim();
    }
    if (region === "NA" && config.channels.announcementsNa.trim()) {
        return config.channels.announcementsNa.trim();
    }
    return config.channels.announcements.trim() || config.channels.mainop.trim();
}
