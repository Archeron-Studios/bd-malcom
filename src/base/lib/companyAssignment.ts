/**
 * Website assignments are shared across companies (`1-1`, `1st Platoon Command`, `Unslotted`, `Reserve`).
 * Discord roles are company-specific. NA is Alpha (`A-1-1`); EU is Bravo (`B-1-1`).
 * Explicit keys such as `Bravo Company Command` or `Unslotted - Bravo` are left as written,
 * except squad codes (`A-1-1` / `B-1-1` / `1-1`), which follow the member's timezone.
 * Bravo has no 4th squad (`B-1-4`, `B-2-4`); those scoped keys are only used when a role exists.
 */
export type CompanyTimezone = "EU" | "NA";

const SQUAD_CODE = /^(?:[AB]-)?(\d+)-(\d+)$/i;

export function companyScopedAssignmentKey(
    assignment: string | null | undefined,
    timezone: CompanyTimezone,
): string | null {
    if (!assignment?.trim()) return null;
    const key = assignment.trim();
    const lower = key.toLowerCase();
    const company = timezone === "EU" ? "Bravo" : "Alpha";
    const letter = timezone === "EU" ? "B" : "A";

    if (lower === "unslotted") return `Unslotted - ${company}`;
    if (lower === "reserve" || lower === "reserves") return `Reserves - ${company}`;
    if (lower === "1st platoon command") return `1st Platoon Command - ${company}`;
    if (lower === "2nd platoon command") return `2nd Platoon Command - ${company}`;

    const squad = key.match(SQUAD_CODE);
    if (squad) {
        return `${letter}-${squad[1]}-${squad[2]}`;
    }

    return key;
}
