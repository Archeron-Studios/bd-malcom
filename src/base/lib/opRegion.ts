import type { IConfig } from "../interfaces/iConfig.js";

/** Community op region. NA announcements use Alpha Company; EU announcements use Bravo Company. */
export type OpRegion = "EU" | "NA";

export const COMPANY_LABEL_BY_REGION: Record<OpRegion, string> = {
    EU: "Bravo Company",
    NA: "Alpha Company",
};

/**
 * Signup roster bucket for someone from the company that is not hosting the op.
 * Alpha posts get one "Bravo Company" category; Bravo posts get one "Alpha Company" category.
 * Same-company members return null and stay in their own squad.
 */
export function visitingCompanyRosterCategory(
    opRegion: OpRegion | null,
    memberTimezone: OpRegion | null | undefined,
): string | null {
    if (!opRegion || !memberTimezone || opRegion === memberTimezone) return null;
    return COMPANY_LABEL_BY_REGION[memberTimezone];
}

/** NA main ops post on the US Eastern clock. EU main ops post on UK time (GMT/BST). */
export const NA_OP_SCHEDULE_TIMEZONE = "America/New_York";
export const EU_OP_SCHEDULE_TIMEZONE = "Europe/London";

export function scheduleTimeZoneForRegion(region: OpRegion | null): string {
    return region === "EU" ? EU_OP_SCHEDULE_TIMEZONE : NA_OP_SCHEDULE_TIMEZONE;
}

export function scheduleClockLabel(timeZone: string): string {
    return timeZone === EU_OP_SCHEDULE_TIMEZONE ? "UK" : "US Eastern";
}

export function resolveOpRegion(event: {
    timezone?: string | null;
    serverName?: string | null;
}): OpRegion | null {
    // The calendar leaves most ops untagged. The server is the region:
    // Main Operations Server is the NA main op, EU Operations Server is the EU main op.
    // That wins over `timezone`, which `/mainop` used to overwrite with the chosen region.
    return (
        regionFromServerName(event.serverName) ??
        normalizeRegionToken(event.timezone) ??
        normalizeRegionToken(event.serverName)
    );
}

function regionFromServerName(raw: string | null | undefined): OpRegion | null {
    const value = raw?.trim().toLowerCase() ?? "";
    if (value.startsWith("eu operations")) return "EU";
    if (value.startsWith("main operations")) return "NA";
    return null;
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
