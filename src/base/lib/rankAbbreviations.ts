/**
 * Full rank label → Discord nickname abbreviation.
 * Keep in sync with the website `Memberarray.ts` (MARINE_RANKS / NAVY_RANKS).
 */

const ENTRIES: readonly [label: string, abbr: string][] = [
    // Marine Enlisted
    ["Recruit", "RCT"],
    ["Private", "Pvt"],
    ["Private First Class", "PFC"],
    ["Lance Corporal", "LCpl"],
    ["Specialist", "SPC"],
    ["Corporal", "Cpl"],
    // Marine NCO
    ["Sergeant", "Sgt"],
    ["Staff Sergeant", "SSgt"],
    ["Gunnery Sergeant", "GySgt"],
    ["Master Sergeant", "MSgt"],
    ["First Sergeant", "1stSgt"],
    ["Master Gunnery Sergeant", "MGySgt"],
    ["Sergeant Major", "SgtMaj"],
    // Marine Warrant
    ["Warrant Officer", "WO"],
    ["Chief Warrant Officer", "CWO"],
    // Marine Officer
    ["Second Lieutenant", "2ndLt"],
    ["First Lieutenant", "1stLt"],
    ["Captain", "CPT"],
    ["Major", "Maj"],
    // Navy Enlisted
    ["Crewman Recruit", "CR"],
    ["Crewman Apprentice", "CA"],
    ["Crewman", "CN"],
    ["Petty Officer Third Class", "PO3"],
    // Navy NCO
    ["Petty Officer Second Class", "PO2"],
    ["Petty Officer First Class", "PO1"],
    ["Chief Petty Officer", "CPO"],
    ["Senior Chief Petty Officer", "SCPO"],
    ["Master Chief Petty Officer", "MCPO"],
    // Navy Officer
    ["Ensign", "ENS"],
    ["Lieutenant Junior Grade", "LTJG"],
    ["Lieutenant", "LT"],
    ["Lieutenant Commander", "LCDR"],
    ["Commander", "CDR"],
];

export const RANK_LABEL_TO_ABBR: Readonly<Record<string, string>> = Object.freeze(
    Object.fromEntries(ENTRIES.map(([label, abbr]) => [label, abbr])),
);

const MAX_FALLBACK_ABBR_LEN = 12;

/** Lowercase keys → canonical label (first seen wins for duplicates). */
const RANK_LABEL_LOWER_TO_CANONICAL: Readonly<Record<string, string>> = Object.freeze(
    Object.fromEntries(ENTRIES.map(([label]) => [label.toLowerCase(), label])),
);

function stripControls(s: string): string {
    return s.replace(/[\u0000-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim();
}

function lookupOverrideCaseInsensitive(
    trimmedRank: string,
    overrides: Record<string, string> | undefined,
): string | undefined {
    if (!overrides) return undefined;
    const direct = overrides[trimmedRank]?.trim();
    if (direct) return direct;
    const lower = trimmedRank.toLowerCase();
    for (const [k, v] of Object.entries(overrides)) {
        if (k.trim().toLowerCase() === lower) {
            const out = v.trim();
            if (out) return out;
        }
    }
    return undefined;
}

/**
 * Resolve shorthand for a service-record rank label. Uses overrides first, then built-in table.
 * Matching is case-insensitive so minor DB / website casing drift still maps.
 * Unknown labels use a shortened sanitized rank string (fits nickname template).
 */
export function resolveRankAbbrev(
    rankLabel: string | null | undefined,
    overrides: Record<string, string> | undefined,
): string {
    const t = rankLabel?.trim() ?? "";
    if (t.length === 0) {
        return "?";
    }
    const fromOverride = lookupOverrideCaseInsensitive(t, overrides);
    if (fromOverride) {
        return fromOverride;
    }
    const builtIn = RANK_LABEL_TO_ABBR[t] ?? RANK_LABEL_TO_ABBR[RANK_LABEL_LOWER_TO_CANONICAL[t.toLowerCase()] ?? ""];
    if (builtIn) {
        return builtIn;
    }
    const fb = stripControls(t);
    if (fb.length === 0) {
        return "?";
    }
    return fb.length <= MAX_FALLBACK_ABBR_LEN ? fb : fb.slice(0, MAX_FALLBACK_ABBR_LEN).trimEnd();
}
