const ZONE = "America/New_York"
const DATE_COUNT = 25
const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"))
const MINUTES = ["00", "15", "30", "45"] as const

type Ymd = { y: number; m: number; d: number }

export type PreferredChoice = { label: string; value: string; default?: boolean }

function easternYmd(date: Date): Ymd {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(date)
    const read = (type: string) => Number(parts.find((part) => part.type === type)?.value)
    return { y: read("year"), m: read("month"), d: read("day") }
}

function addCalendarDays(start: Ymd, days: number): Ymd {
    const utc = new Date(Date.UTC(start.y, start.m - 1, start.d + days))
    return { y: utc.getUTCFullYear(), m: utc.getUTCMonth() + 1, d: utc.getUTCDate() }
}

function ymdKey(value: Ymd): string {
    return `${value.y}-${String(value.m).padStart(2, "0")}-${String(value.d).padStart(2, "0")}`
}

function parseYmd(value: string): Ymd | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (!match) return null
    const y = Number(match[1])
    const m = Number(match[2])
    const d = Number(match[3])
    const utc = new Date(Date.UTC(y, m - 1, d))
    if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== m - 1 || utc.getUTCDate() !== d) return null
    return { y, m, d }
}

function dayNumber(value: Ymd): number {
    return Date.UTC(value.y, value.m - 1, value.d) / 86_400_000
}

function dateLabel(value: Ymd): string {
    const utc = new Date(Date.UTC(value.y, value.m - 1, value.d, 12))
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(utc)
    const month = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short" }).format(utc)
    return `${weekday} ${value.d} ${month} ${value.y}`
}

function offsetMinutes(instant: Date): number {
    const name = new Intl.DateTimeFormat("en-US", {
        timeZone: ZONE,
        timeZoneName: "shortOffset",
    }).formatToParts(instant).find((part) => part.type === "timeZoneName")?.value ?? "GMT-5"
    const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name)
    if (!match) return -300
    const sign = match[1] === "-" ? -1 : 1
    return sign * (Number(match[2]) * 60 + Number(match[3] ?? "0"))
}

function wallToInstant(value: Ymd, hour: number, minute: number): Date {
    const guess = new Date(Date.UTC(value.y, value.m - 1, value.d, hour, minute))
    const firstOffset = offsetMinutes(guess)
    const corrected = new Date(guess.getTime() - firstOffset * 60_000)
    const secondOffset = offsetMinutes(corrected)
    if (secondOffset === firstOffset) return corrected
    return new Date(guess.getTime() - secondOffset * 60_000)
}

function zoneAbbrev(instant: Date): string {
    return new Intl.DateTimeFormat("en-US", {
        timeZone: ZONE,
        timeZoneName: "short",
    }).formatToParts(instant).find((part) => part.type === "timeZoneName")?.value ?? "ET"
}

export function preferredDateOptions(now = new Date()): PreferredChoice[] {
    const today = easternYmd(now)
    return Array.from({ length: DATE_COUNT }, (_, index) => {
        const day = addCalendarDays(today, index)
        return { label: dateLabel(day), value: ymdKey(day) }
    })
}

export function preferredHourOptions(): PreferredChoice[] {
    return HOURS.map((value) => ({ label: value, value, default: value === "19" }))
}

export function preferredMinuteOptions(): PreferredChoice[] {
    return MINUTES.map((value) => ({ label: value, value, default: value === "00" }))
}

/** Same text the site stores: `Sat 8 Nov 2026, 19:00 EST`. A blank date stays blank. */
export function preferredWhenFromChoices(
    date: string | null,
    hour: string | null,
    minute: string | null,
    now = new Date(),
): string | null {
    if (!date) return null
    const parsed = parseYmd(date)
    if (!parsed) throw new Error("Pick a date from the list.")
    const delta = dayNumber(parsed) - dayNumber(easternYmd(now))
    if (delta < -1 || delta > DATE_COUNT) throw new Error("Pick a date from the list.")
    const chosenHour = hour && HOURS.includes(hour) ? hour : "19"
    const chosenMinute = minute && (MINUTES as readonly string[]).includes(minute) ? minute : "00"
    const stamp = `${dateLabel(parsed)}, ${chosenHour}:${chosenMinute} ${zoneAbbrev(wallToInstant(parsed, Number(chosenHour), Number(chosenMinute)))}`
    if (stamp.length > 80) throw new Error("That time could not be saved.")
    return stamp
}
