import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    ChatInputCommandInteraction,
    Collection,
    EmbedBuilder,
    Guild,
    GuildEmoji,
    Message,
    MessageFlags,
    ModalBuilder,
    ModalSubmitInteraction,
    Role,
    TextChannel,
    TextInputBuilder,
    TextInputStyle,
    DiscordAPIError,
} from "discord.js";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { OpType, Prisma } from "@prisma/client";
import prisma from "../../classes/Database.js";
import { Logger } from "../../classes/Logger.js";
import type { IConfig, IRoleMappings } from "../../interfaces/iConfig.js";
import { DEFAULT_OP_IMAGE_URL, DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS } from "../../interfaces/iConfig.js";
import { companyScopedAssignmentKey, type CompanyTimezone } from "../../lib/companyAssignment.js";
import {
    announcementsChannelIdForRegion,
    COMPANY_LABEL_BY_REGION,
    NA_OP_SCHEDULE_TIMEZONE,
    resolveOpRegion,
    scheduleClockLabel,
    scheduleTimeZoneForRegion,
    visitingCompanyRosterCategory,
    type OpRegion,
} from "../../lib/opRegion.js";

export interface SignupEntry {
    userId: string;
    signedAt: number;
}

export type SignupStore = Map<string, SignupEntry[]>;

type SignupExpiryStore = Map<string, number>;
type PostContextStore = Map<string, SignupPostContext>;

export type OpPostKind = "main" | "fun" | "gamenight";

export interface SignupPostContext {
    kind: OpPostKind;
    opEventId?: string;
    title: string;
    description: string;
    timeFieldValue: string;
    color: number;
    eventStartUtc?: Date;
    eventEndUtc?: Date;
    signupClosesAt?: number;
    loaEnabled: boolean;
    flatAttendance: boolean;
    region?: OpRegion | null;
}

interface SquadMappingConfig {
    squadOrder: string[];
    squadOrderByRegion?: Partial<Record<OpRegion, string[]>>;
    assignmentToSquad: Record<string, string>;
    squadToAssignmentKey: Record<string, string>;
    squadEmoji: Record<string, string>;
}

export interface OpEventSnapshot {
    id: string;
    title: string;
    description: string | null;
    startUtc: Date;
    endUtc: Date;
    opType: OpType;
    zeusName: string | null;
    secondaryZeusName: string | null;
    opImageUrl: string | null;
    timezone: string | null;
    serverName: string | null;
    discordSignupMessageId?: string | null;
}

const MAINOP_SIGNUP_BUTTON_ID = "mainop_signup";
const MAINOP_LOA_BUTTON_ID = "mainop_loa";
const MAINOP_UNATTEND_BUTTON_PREFIX = "mainop_unattend:";
const MAINOP_UNLOA_BUTTON_PREFIX = "mainop_unloa:";
const MAINOP_LOA_MODAL_PREFIX = "mainop_loa_modal:";
/** Fallback when no calendar end time exists (e.g. game night). */
const SIGNUP_FALLBACK_DURATION_MS = 12 * 60 * 60 * 1000;
const ZEUS_CUSTOM_EMOJI_NAME = "zeus";
/** Node setTimeout max delay (~24.8 days). Longer locks are re-armed in chunks. */
export const MAX_SET_TIMEOUT_MS = 2_147_483_647;
/** Placeholder written to `discordSignupMessageId` while a post is in flight. */
const SIGNUP_POST_CLAIM_SENTINEL = "__posting__";
/** Placeholder written to `discordLoaBoardMessageId` while a board post is in flight. */
const LOA_BOARD_CLAIM_SENTINEL = "__posting__";
/**
 * How long a concurrent caller waits for an in-flight signup post before giving up.
 * Must be longer than a slow Discord `channel.send` + embed build — the old ~3s wait
 * caused reclaim-while-still-posting duplicates.
 */
const SIGNUP_POST_IN_FLIGHT_WAIT_ATTEMPTS = 60;
const SIGNUP_POST_IN_FLIGHT_WAIT_MS = 500;
/** Only steal a `__posting__` claim after it has been held at least this long (crash recovery). */
const SIGNUP_POST_CLAIM_STALE_MS = 2 * 60 * 1000;

const mainOpSignupExpiryStore: SignupExpiryStore = new Map<string, number>();
const mainOpSignupTimeoutStore: Map<string, NodeJS.Timeout> = new Map<string, NodeJS.Timeout>();
const signupPostContextStore: PostContextStore = new Map<string, SignupPostContext>();
/** Serializes Discord edits per announcement message to avoid concurrent refresh races. */
const announcementEditQueues = new Map<string, Promise<unknown>>();
/** Serializes LOA board sync per op event. */
const loaBoardSyncQueues = new Map<string, Promise<unknown>>();
/** Serializes signup announcement posts per op event (same process). */
const signupPostQueues = new Map<string, Promise<unknown>>();
/** opEventId → Discord message id (dedupe option A). */
const opEventPostedMessageStore: Map<string, string> = new Map<string, string>();

const opEventSelect = {
    id: true,
    title: true,
    description: true,
    startUtc: true,
    endUtc: true,
    opType: true,
    zeusName: true,
    secondaryZeusName: true,
    opImageUrl: true,
    timezone: true,
    serverName: true,
    discordSignupMessageId: true,
} as const;

function loadSquadMappings(): SquadMappingConfig {
    try {
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const filePath = path.resolve(__dirname, "../../../../data/mainOpSquadMappings.json");
        const raw = fs.readFileSync(filePath, "utf-8");
        const parsed = JSON.parse(raw) as SquadMappingConfig;

        return {
            squadOrder: parsed.squadOrder ?? ["Unassigned"],
            squadOrderByRegion: parsed.squadOrderByRegion ?? {},
            assignmentToSquad: parsed.assignmentToSquad ?? {},
            squadToAssignmentKey: parsed.squadToAssignmentKey ?? {},
            squadEmoji: parsed.squadEmoji ?? {},
        };
    } catch {
        return {
            squadOrder: ["Unassigned"],
            squadOrderByRegion: {},
            assignmentToSquad: {},
            squadToAssignmentKey: {},
            squadEmoji: {},
        };
    }
}

const squadMappings = loadSquadMappings();

function getUnslottedSquadName(): string {
    const explicitUnslotted = squadMappings.squadOrder.find((name) => /unslotted/i.test(name));
    return explicitUnslotted ?? "Unassigned";
}

function mapAssignmentToSquad(
    assignment: string | null | undefined,
    timezone?: CompanyTimezone | null,
): string {
    const unslottedSquad = getUnslottedSquadName();
    if (!assignment) return unslottedSquad;

    if (timezone) {
        const scoped = companyScopedAssignmentKey(assignment, timezone);
        if (scoped) {
            const scopedSquad = squadMappings.assignmentToSquad[scoped];
            if (scopedSquad) return scopedSquad;
            if (allSquadNames().includes(scoped)) return scoped;
            // Rewritten to a company slot that has no Discord role (Bravo has no 4th squad).
            if (scoped !== assignment.trim()) return unslottedSquad;
        }
    }

    const mappedSquad = squadMappings.assignmentToSquad[assignment];
    if (mappedSquad) return mappedSquad;
    if (squadMappings.squadOrder.includes(assignment) || allSquadNames().includes(assignment)) return assignment;
    return unslottedSquad;
}

function buildDiscordTimestamp(date: Date): string {
    return `<t:${Math.floor(date.getTime() / 1000)}:F>`;
}

function buildDiscordRelativeTimestamp(date: Date): string {
    return `<t:${Math.floor(date.getTime() / 1000)}:R>`;
}

function resolveAnnouncementsChannelId(config: IConfig, region: OpRegion | null = null): string {
    return announcementsChannelIdForRegion(config, region);
}

function candidateAnnouncementChannelIds(config: IConfig, region: OpRegion | null): string[] {
    const ids = [
        announcementsChannelIdForRegion(config, region),
        announcementsChannelIdForRegion(config, null),
        config.channels.announcementsEu.trim(),
        config.channels.announcementsNa.trim(),
    ];
    return [...new Set(ids.filter((id) => id.length > 0))];
}

async function findAnnouncementMessage(
    guild: Guild,
    config: IConfig,
    messageId: string,
    region: OpRegion | null,
): Promise<{ message: Message; channel: TextChannel } | null> {
    for (const channelId of candidateAnnouncementChannelIds(config, region)) {
        const channel = await guild.channels.fetch(channelId).catch(() => null);
        if (!(channel instanceof TextChannel)) continue;
        const message = await channel.messages.fetch(messageId).catch(() => null);
        if (message) return { message, channel };
    }
    return null;
}

function allSquadNames(): string[] {
    const names = [...squadMappings.squadOrder];
    for (const list of Object.values(squadMappings.squadOrderByRegion ?? {})) {
        for (const name of list ?? []) {
            if (!names.includes(name)) names.push(name);
        }
    }
    return names;
}

function squadOrderForRegion(region: OpRegion | null): string[] {
    const regional = region ? squadMappings.squadOrderByRegion?.[region] : undefined;
    if (regional && regional.length > 0) return regional;
    return squadMappings.squadOrder;
}

/** Host-company squads, plus one category for the other company as a whole. */
function squadOrderForSignup(region: OpRegion | null): string[] {
    const order = [...squadOrderForRegion(region)];
    const visiting =
        region === "NA" ? COMPANY_LABEL_BY_REGION.EU : region === "EU" ? COMPANY_LABEL_BY_REGION.NA : null;
    if (visiting && !order.includes(visiting)) order.push(visiting);
    return order;
}

function signupSquadName(
    assignment: string | null | undefined,
    memberTimezone: CompanyTimezone | null | undefined,
    opRegion: OpRegion | null,
): string {
    return (
        visitingCompanyRosterCategory(opRegion, memberTimezone) ??
        mapAssignmentToSquad(assignment, memberTimezone)
    );
}

const EMBED_FIELD_VALUE_MAX = 1024;

function fitEmbedLines(lines: string[], emptyText: string): string {
    if (lines.length === 0) return emptyText;
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const next = kept.length > 0 ? `${kept.join("\n")}\n${line}` : line;
        if (next.length <= EMBED_FIELD_VALUE_MAX) {
            kept.push(line);
            continue;
        }
        const note = `> _…and ${lines.length - i} more_`;
        const withNote = kept.length > 0 ? `${kept.join("\n")}\n${note}` : note;
        if (withNote.length <= EMBED_FIELD_VALUE_MAX) return withNote;
        return (kept.join("\n") || line).slice(0, EMBED_FIELD_VALUE_MAX);
    }
    return kept.join("\n");
}

function isPublicImageUrl(url: string | null | undefined): url is string {
    if (!url?.trim()) return false;
    try {
        const parsed = new URL(url.trim());
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

function resolveOpEmbedImageUrl(
    calendarEvent: OpEventSnapshot | null,
    defaultOpImageUrl: string,
): string | null {
    if (isPublicImageUrl(calendarEvent?.opImageUrl)) return calendarEvent.opImageUrl;
    if (isPublicImageUrl(defaultOpImageUrl)) return defaultOpImageUrl.trim();
    return null;
}

export function parseFunOpTimeEst(input: string): Date | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    if (/^\d{10}$/.test(trimmed)) {
        const epochMs = Number(trimmed) * 1000;
        const date = new Date(epochMs);
        return Number.isNaN(date.getTime()) ? null : date;
    }

    const cleaned = trimmed
        .replace(/\b(?:EST|EDT|ET)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();

    const match = cleaned.match(
        /^(?:(sunday|sun|monday|mon|tuesday|tue|wednesday|wed|thursday|thu|friday|fri|saturday|sat)\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i,
    );
    if (!match) return null;

    const weekdayInput = match[1]?.toLowerCase();
    const hourRaw = Number(match[2]);
    const minute = Number(match[3] ?? "0");
    const meridiemRaw = match[4];
    if (!meridiemRaw) return null;
    const meridiem = meridiemRaw.toLowerCase();

    if (hourRaw < 1 || hourRaw > 12 || minute < 0 || minute > 59) return null;

    let hour24 = hourRaw % 12;
    if (meridiem === "pm") hour24 += 12;

    const weekdayMap: Record<string, string> = {
        sun: "Sun",
        sunday: "Sun",
        mon: "Mon",
        monday: "Mon",
        tue: "Tue",
        tuesday: "Tue",
        wed: "Wed",
        wednesday: "Wed",
        thu: "Thu",
        thursday: "Thu",
        fri: "Fri",
        friday: "Fri",
        sat: "Sat",
        saturday: "Sat",
    };
    let targetWeekday: string | null = null;
    if (weekdayInput) {
        const mappedWeekday = weekdayMap[weekdayInput];
        if (!mappedWeekday) return null;
        targetWeekday = mappedWeekday;
    }

    const probe = new Date(Date.now());
    probe.setSeconds(0, 0);
    probe.setMinutes(probe.getMinutes() + 1);

    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        weekday: "short",
        hour: "numeric",
        minute: "numeric",
        hour12: false,
    });

    for (let i = 0; i < 60 * 24 * 14; i++) {
        const parts = formatter.formatToParts(probe);
        const weekday = parts.find((p) => p.type === "weekday")?.value;
        const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "-1");
        const partMinute = Number(parts.find((p) => p.type === "minute")?.value ?? "-1");
        const weekdayMatches = targetWeekday ? weekday === targetWeekday : true;

        if (weekdayMatches && hour === hour24 && partMinute === minute) {
            return new Date(probe.getTime());
        }

        probe.setMinutes(probe.getMinutes() + 1);
    }

    return null;
}

export async function listUpcomingMainOpEvents(): Promise<OpEventSnapshot[]> {
    const now = new Date();
    return prisma.bd_op_event.findMany({
        where: {
            cancelled: false,
            opType: { in: [OpType.CAMPAIGN, OpType.SIDE_OPERATION] },
            startUtc: { gte: now },
        },
        orderBy: { startUtc: "asc" },
        select: opEventSelect,
    });
}

export async function getUpcomingMainOpEvent(): Promise<OpEventSnapshot | null> {
    const events = await listUpcomingMainOpEvents();
    return events[0] ?? null;
}

async function selectMainOpForManualPost(region: OpRegion | null): Promise<OpEventSnapshot | null> {
    const events = await listUpcomingMainOpEvents();
    if (!region) return events[0] ?? null;
    return events.find((event) => resolveOpRegion(event) === region) ?? null;
}

export async function getUpcomingFunOpEvent(): Promise<OpEventSnapshot | null> {
    const now = new Date();
    const event = await prisma.bd_op_event.findFirst({
        where: {
            cancelled: false,
            opType: OpType.FUN_OPERATION,
            startUtc: { gte: now },
        },
        orderBy: { startUtc: "asc" },
        select: opEventSelect,
    });
    return event;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

type ZonedParts = {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
};

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedFormatter(timeZone: string): Intl.DateTimeFormat {
    let formatter = zonedFormatters.get(timeZone);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat("en-US", {
            timeZone,
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric",
            second: "numeric",
            hour12: false,
        });
        zonedFormatters.set(timeZone, formatter);
    }
    return formatter;
}

function readZonedParts(instant: Date, timeZone: string): ZonedParts {
    const parts = zonedFormatter(timeZone).formatToParts(instant);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    let hour = Number(get("hour"));
    if (hour === 24) hour = 0;
    return {
        year: Number(get("year")),
        month: Number(get("month")),
        day: Number(get("day")),
        hour,
        minute: Number(get("minute")),
        second: Number(get("second")),
    };
}

function isMidnightOn(parts: ZonedParts, year: number, month: number, day: number): boolean {
    return parts.year === year && parts.month === month && parts.day === day && parts.hour === 0 && parts.minute === 0;
}

/** 00:00 in `timeZone` on that calendar date, as a UTC instant. */
function getZonedMidnightUtc(year: number, month: number, day: number, timeZone: string): Date | null {
    const noonUtc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    const noon = readZonedParts(noonUtc, timeZone);
    const localMs = ((noon.hour * 60 + noon.minute) * 60 + noon.second) * 1000;
    const candidates = [
        new Date(noonUtc.getTime() - localMs),
        new Date(noonUtc.getTime() - localMs - ONE_DAY_MS),
        new Date(noonUtc.getTime() - localMs + ONE_DAY_MS),
    ];
    for (const candidate of candidates) {
        if (isMidnightOn(readZonedParts(candidate, timeZone), year, month, day)) return candidate;
    }
    return null;
}

function getZonedMidnightContaining(instant: Date, timeZone: string): Date {
    const { year, month, day } = readZonedParts(instant, timeZone);
    return getZonedMidnightUtc(year, month, day, timeZone) ?? instant;
}

function getPreviousZonedMidnight(midnight: Date, timeZone: string): Date {
    const probe = new Date(midnight.getTime() - 1);
    const { year, month, day } = readZonedParts(probe, timeZone);
    return getZonedMidnightUtc(year, month, day, timeZone) ?? new Date(midnight.getTime() - ONE_DAY_MS);
}

function isSameZonedCalendarDay(a: Date, b: Date, timeZone: string): boolean {
    const pa = readZonedParts(a, timeZone);
    const pb = readZonedParts(b, timeZone);
    return pa.year === pb.year && pa.month === pb.month && pa.day === pb.day;
}

function scheduleTimeZoneForEvent(event: { timezone?: string | null; serverName?: string | null }): string {
    return scheduleTimeZoneForRegion(resolveOpRegion(event));
}

function formatZonedDateTime(date: Date, timeZone: string): string {
    return new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
    }).format(date);
}

/** Human-readable US Eastern time for logs / admin (NA calendar clock). */
export function formatEasternDateTime(date: Date): string {
    return formatZonedDateTime(date, NA_OP_SCHEDULE_TIMEZONE);
}

function resolveScheduledMainOpPostLeadMs(config?: Pick<IConfig, "operations">): number {
    const hours = config?.operations.scheduledMainOpPostLeadHours ?? DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS;
    return hours * 60 * 60 * 1000;
}

/**
 * Fixed 00:00 post instant for this op (not adjusted for "now").
 *
 * NA uses US Eastern. EU uses UK time. Same-day midnight when that is still ≥ lead
 * before start, otherwise midnight on the previous day of that clock.
 */
export function getMainOpScheduledPostTarget(
    event: OpEventSnapshot,
    config?: Pick<IConfig, "operations">,
): Date {
    const timeZone = scheduleTimeZoneForEvent(event);
    const leadMs = resolveScheduledMainOpPostLeadMs(config);
    const opDayMidnight = getZonedMidnightContaining(event.startUtc, timeZone);
    const msAfterOpDayMidnight = event.startUtc.getTime() - opDayMidnight.getTime();
    return msAfterOpDayMidnight >= leadMs
        ? opDayMidnight
        : getPreviousZonedMidnight(opDayMidnight, timeZone);
}

/**
 * Next scheduler run for this op's signup post, or null when the post window has passed.
 *
 * Catch-up is allowed only on the calendar date of {@link getMainOpScheduledPostTarget}
 * in that op's clock, not on later days (including other weeks with the same weekday).
 */
export function getMainOpScheduledPostTime(
    event: OpEventSnapshot,
    from: Date = new Date(),
    config?: Pick<IConfig, "operations">,
): Date | null {
    const timeZone = scheduleTimeZoneForEvent(event);
    const target = getMainOpScheduledPostTarget(event, config);
    if (target.getTime() > from.getTime()) {
        return target;
    }
    if (isSameZonedCalendarDay(from, target, timeZone) && from.getTime() < event.startUtc.getTime()) {
        return from;
    }
    return null;
}

/** True when a scheduled autopost should run for this op at `now`. */
export function shouldRunScheduledMainOpPostNow(
    event: OpEventSnapshot,
    now: Date = new Date(),
    config?: Pick<IConfig, "operations">,
): boolean {
    const timeZone = scheduleTimeZoneForEvent(event);
    const target = getMainOpScheduledPostTarget(event, config);
    return (
        isSameZonedCalendarDay(now, target, timeZone) &&
        now.getTime() >= target.getTime() &&
        now.getTime() < event.startUtc.getTime()
    );
}

/** @deprecated Use {@link getMainOpScheduledPostTime} with calendar event. */
export function getNextMainOpPostTime(from: Date = new Date()): Date {
    return from;
}

export interface ScheduledMainOpPost {
    at: Date;
    event: OpEventSnapshot;
}

function storedSignupMessageId(event: OpEventSnapshot): string {
    return event.discordSignupMessageId?.trim() ?? "";
}

export async function getNextScheduledMainOpPost(
    from: Date = new Date(),
    config?: Pick<IConfig, "operations">,
): Promise<ScheduledMainOpPost | null> {
    const events = await listUpcomingMainOpEvents();
    if (events.length === 0) return null;

    let earliest: ScheduledMainOpPost | null = null;
    let nextStartAfterPosted: Date | null = null;

    for (const event of events) {
        const stored = storedSignupMessageId(event);
        if (stored && isPostingSentinel(stored)) {
            return { at: new Date(from.getTime() + 30_000), event };
        }
        if (stored) {
            if (event.startUtc.getTime() > from.getTime()) {
                if (!nextStartAfterPosted || event.startUtc.getTime() < nextStartAfterPosted.getTime()) {
                    nextStartAfterPosted = event.startUtc;
                }
            }
            continue;
        }

        const postTime = getMainOpScheduledPostTime(event, from, config);
        if (postTime && (!earliest || postTime.getTime() < earliest.at.getTime())) {
            earliest = { at: postTime, event };
        }
    }

    if (earliest) return earliest;
    if (!nextStartAfterPosted) return null;
    const waiting = events.find((event) => event.startUtc.getTime() === nextStartAfterPosted!.getTime());
    return waiting ? { at: nextStartAfterPosted, event: waiting } : null;
}

export async function getNextScheduledMainOpPostTime(
    from: Date = new Date(),
    config?: Pick<IConfig, "operations">,
): Promise<Date | null> {
    const next = await getNextScheduledMainOpPost(from, config);
    return next?.at ?? null;
}

/** Upcoming main/campaign ops whose signup post should go out now and is not already posted. */
export async function listDueScheduledMainOpEvents(
    now: Date = new Date(),
    config?: Pick<IConfig, "operations">,
): Promise<OpEventSnapshot[]> {
    const events = await listUpcomingMainOpEvents();
    return events.filter((event) => {
        if (!shouldRunScheduledMainOpPostNow(event, now, config)) return false;
        const stored = storedSignupMessageId(event);
        return !stored || isPostingSentinel(stored);
    });
}

function formatGuildEmojiLabel(
    emojiName: string,
    label: string,
    emojis?: Collection<string, GuildEmoji>,
): string {
    const emoji = emojis?.find((item) => item.name === emojiName);
    if (emoji) return `${emoji.toString()} ${label}`;
    return `:${emojiName}: ${label}`;
}

function buildZeusEmbedField(
    event: OpEventSnapshot | null,
    emojis?: Collection<string, GuildEmoji>,
): { name: string; value: string } | null {
    if (!event) return null;
    const primary = event.zeusName?.trim();
    const secondary = event.secondaryZeusName?.trim();
    if (!primary && !secondary) return null;

    const zeusLabel = formatGuildEmojiLabel(ZEUS_CUSTOM_EMOJI_NAME, "Zeus", emojis);
    if (primary && secondary) {
        return {
            name: `${zeusLabel} (2/2)`,
            value: `> ${primary}\n> ${secondary}`,
        };
    }
    const name = primary ?? secondary!;
    return {
        name: `${zeusLabel} (1/1)`,
        value: `> ${name}`,
    };
}

function countZeusSlots(event: OpEventSnapshot | null): number {
    if (!event) return 0;
    let count = 0;
    if (event.zeusName?.trim()) count++;
    if (event.secondaryZeusName?.trim()) count++;
    return count;
}

function runAnnouncementMessageEdit<T>(messageId: string, task: () => Promise<T>): Promise<T> {
    const prev = announcementEditQueues.get(messageId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    announcementEditQueues.set(messageId, next);
    return next.finally(() => {
        if (announcementEditQueues.get(messageId) === next) {
            announcementEditQueues.delete(messageId);
        }
    }) as Promise<T>;
}

function runLoaBoardSync<T>(opEventId: string, task: () => Promise<T>): Promise<T> {
    const prev = loaBoardSyncQueues.get(opEventId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    loaBoardSyncQueues.set(opEventId, next);
    return next.finally(() => {
        if (loaBoardSyncQueues.get(opEventId) === next) {
            loaBoardSyncQueues.delete(opEventId);
        }
    }) as Promise<T>;
}

function runSignupPostQueue<T>(opEventId: string, task: () => Promise<T>): Promise<T> {
    const prev = signupPostQueues.get(opEventId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    signupPostQueues.set(opEventId, next);
    return next.finally(() => {
        if (signupPostQueues.get(opEventId) === next) {
            signupPostQueues.delete(opEventId);
        }
    }) as Promise<T>;
}

function isSignupPostClaimSentinel(messageId: string | null | undefined): boolean {
    if (!messageId) return false;
    return messageId === SIGNUP_POST_CLAIM_SENTINEL || messageId.startsWith(`${SIGNUP_POST_CLAIM_SENTINEL}:`);
}

function isPostingSentinel(messageId: string | null | undefined): boolean {
    return isSignupPostClaimSentinel(messageId) || messageId === LOA_BOARD_CLAIM_SENTINEL;
}

function makeSignupPostClaimSentinel(): string {
    return `${SIGNUP_POST_CLAIM_SENTINEL}:${Date.now()}`;
}

/** Age of a claim sentinel in ms, or null if not a signup claim. Untimestamped legacy → treated as stale. */
function signupPostClaimAgeMs(messageId: string): number | null {
    if (messageId === SIGNUP_POST_CLAIM_SENTINEL) return SIGNUP_POST_CLAIM_STALE_MS;
    const match = /^__posting__:(\d+)$/.exec(messageId);
    if (!match) return null;
    return Math.max(0, Date.now() - Number(match[1]));
}

function isUnknownDiscordMessageError(err: unknown): boolean {
    return err instanceof DiscordAPIError && err.code === 10008;
}

function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function replyButtonEphemeral(
    interaction: ButtonInteraction,
    content: string,
    components?: ActionRowBuilder<ButtonBuilder>[],
): Promise<void> {
    if (interaction.deferred || interaction.replied) {
        await interaction
            .editReply({
                content,
                components: components ?? [],
            })
            .catch(() => undefined);
    } else {
        await interaction
            .reply({
                content,
                components: components ?? [],
                flags: MessageFlags.Ephemeral,
            })
            .catch(() => undefined);
    }
}

type SignupPostClaimResult = "claimed" | "already_posted" | "in_progress";

async function tryClaimSignupPost(
    opEventId: string,
): Promise<{ result: SignupPostClaimResult; claimToken: string | null }> {
    const claimToken = makeSignupPostClaimSentinel();
    const claimed = await prisma.bd_op_event.updateMany({
        where: { id: opEventId, discordSignupMessageId: null },
        data: { discordSignupMessageId: claimToken },
    });
    if (claimed.count > 0) return { result: "claimed", claimToken };

    const event = await prisma.bd_op_event.findUnique({
        where: { id: opEventId },
        select: { discordSignupMessageId: true },
    });
    const stored = event?.discordSignupMessageId?.trim();
    if (!stored || isSignupPostClaimSentinel(stored)) {
        return { result: "in_progress", claimToken: null };
    }
    return { result: "already_posted", claimToken: null };
}

async function releaseSignupPostClaim(opEventId: string, claimToken?: string | null): Promise<void> {
    if (claimToken) {
        await prisma.bd_op_event
            .updateMany({
                where: { id: opEventId, discordSignupMessageId: claimToken },
                data: { discordSignupMessageId: null },
            })
            .catch(() => undefined);
        return;
    }

    const event = await prisma.bd_op_event
        .findUnique({
            where: { id: opEventId },
            select: { discordSignupMessageId: true },
        })
        .catch(() => null);
    const stored = event?.discordSignupMessageId?.trim();
    if (!stored || !isSignupPostClaimSentinel(stored)) return;

    await prisma.bd_op_event
        .updateMany({
            where: { id: opEventId, discordSignupMessageId: stored },
            data: { discordSignupMessageId: null },
        })
        .catch(() => undefined);
}

/**
 * Steal a stuck `__posting__` claim (crash mid-post) so a later attempt can proceed.
 * Only succeeds when the claim value is unchanged and older than {@link SIGNUP_POST_CLAIM_STALE_MS}.
 */
async function reclaimStaleSignupPostClaim(
    opEventId: string,
): Promise<{ reclaimed: boolean; claimToken: string | null }> {
    const event = await prisma.bd_op_event.findUnique({
        where: { id: opEventId },
        select: { discordSignupMessageId: true },
    });
    const stored = event?.discordSignupMessageId?.trim();
    if (!stored || !isSignupPostClaimSentinel(stored)) {
        return { reclaimed: false, claimToken: null };
    }

    const ageMs = signupPostClaimAgeMs(stored);
    if (ageMs === null || ageMs < SIGNUP_POST_CLAIM_STALE_MS) {
        return { reclaimed: false, claimToken: null };
    }

    const claimToken = makeSignupPostClaimSentinel();
    // Atomic swap: only reclaim if the exact sentinel is still held (no release-to-null race).
    const claimed = await prisma.bd_op_event.updateMany({
        where: { id: opEventId, discordSignupMessageId: stored },
        data: { discordSignupMessageId: claimToken },
    });
    return claimed.count > 0
        ? { reclaimed: true, claimToken }
        : { reclaimed: false, claimToken: null };
}

async function waitForExistingSignupPost(
    channel: TextChannel,
    opEventId: string,
    maxAttempts = SIGNUP_POST_IN_FLIGHT_WAIT_ATTEMPTS,
): Promise<string | null> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const existingUrl = await findExistingPostForEvent(channel, opEventId);
        if (existingUrl) return existingUrl;

        const event = await prisma.bd_op_event.findUnique({
            where: { id: opEventId },
            select: { discordSignupMessageId: true },
        });
        const stored = event?.discordSignupMessageId?.trim();
        // Real ID appeared but fetch failed — keep waiting; sentinel means still in flight.
        if (stored && !isSignupPostClaimSentinel(stored)) {
            const url = await findExistingPostForEvent(channel, opEventId);
            if (url) return url;
        }
        if (!stored) return null;

        await sleepMs(SIGNUP_POST_IN_FLIGHT_WAIT_MS);
    }
    return null;
}

function loaOperationLabel(opType: OpType): string {
    return opType === OpType.CAMPAIGN ? "Campaign Operation" : "Main Operation";
}

interface LoaBoardEntry {
    playerName: string;
    reason: string;
    assignment: string;
    timezone: CompanyTimezone;
    createdAt: Date;
}

function assignmentSortKey(assignment: string): number {
    const squad = mapAssignmentToSquad(assignment);
    const order = allSquadNames();
    const idx = order.indexOf(squad);
    return idx >= 0 ? idx : order.length;
}

function formatLoaBoardLine(entry: LoaBoardEntry): string {
    const truncatedReason = entry.reason.length > 240 ? `${entry.reason.slice(0, 237)}…` : entry.reason;
    return `> **${entry.playerName}** — ${truncatedReason}`;
}

function joinLoaBoardLines(lines: string[], maxLen = 1024): string {
    const parts: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const candidate = parts.length > 0 ? `${parts.join("\n")}\n${line}` : line;
        if (candidate.length > maxLen) {
            const omitted = lines.length - i;
            if (parts.length > 0) {
                parts.push(`> _…and ${omitted} more_`);
            } else {
                parts.push(line.slice(0, maxLen - 1));
            }
            break;
        }
        parts.push(line);
    }
    return parts.join("\n");
}

type DbClient = Prisma.TransactionClient | typeof prisma;

async function readSignupEntries(db: DbClient, opEventId: string): Promise<SignupEntry[]> {
    const rows = await db.bd_op_signup.findMany({
        where: { opEventId },
        orderBy: { signedAt: "asc" },
        select: { signedAt: true, User: { select: { discordId: true } } },
    });
    const entries: SignupEntry[] = [];
    for (const row of rows) {
        if (row.User.discordId) {
            entries.push({ userId: row.User.discordId, signedAt: row.signedAt.getTime() });
        }
    }
    return entries;
}

async function readLoaBoardEntries(db: DbClient, opEventId: string): Promise<LoaBoardEntry[]> {
    const loas = await db.bd_op_loa.findMany({
        where: { opEventId },
        orderBy: { createdAt: "asc" },
        select: {
            playerName: true,
            reason: true,
            createdAt: true,
            User: { select: { bd_servicerecord: { select: { Assignment: true, Timezone: true } } } },
        },
    });
    return loas.map((loa) => ({
        playerName: loa.playerName?.trim() || "Unknown",
        reason: loa.reason,
        assignment: loa.User.bd_servicerecord?.Assignment?.trim() || "Unslotted",
        timezone: loa.User.bd_servicerecord?.Timezone === "EU" ? "EU" : "NA",
        createdAt: loa.createdAt,
    }));
}

function rememberPostContext(messageId: string, event: OpEventSnapshot): SignupPostContext {
    const cached = signupPostContextStore.get(messageId);
    if (cached) return cached;
    const ctx =
        event.opType === OpType.FUN_OPERATION ? postContextFromFunEvent(event) : postContextFromMainEvent(event);
    signupPostContextStore.set(messageId, ctx);
    return ctx;
}

async function fetchLoaBoardEntries(opEventId: string): Promise<LoaBoardEntry[]> {
    return readLoaBoardEntries(prisma, opEventId);
}

async function buildLoaBoardEmbed(
    calendarEvent: OpEventSnapshot,
    opEventId: string,
    guild: Guild,
    roleMappings: IRoleMappings,
    preloadedEntries?: LoaBoardEntry[],
): Promise<EmbedBuilder> {
    const entries = preloadedEntries ?? (await fetchLoaBoardEntries(opEventId));
    const grouped = new Map<string, LoaBoardEntry[]>();

    for (const entry of entries) {
        const squadName = mapAssignmentToSquad(entry.assignment, entry.timezone);
        const bucket = grouped.get(squadName) ?? [];
        bucket.push(entry);
        grouped.set(squadName, bucket);
    }

    const sortedAssignments = [...grouped.keys()].sort((a, b) => assignmentSortKey(a) - assignmentSortKey(b));
    const region = resolveOpRegion(calendarEvent);
    const squadEmojiTitles = await buildSquadEmojiTitleMap(guild, roleMappings, undefined, region);
    const regionPrefix = region ? `${region} ` : "";
    const embed = new EmbedBuilder()
        .setTitle(`${regionPrefix}${loaOperationLabel(calendarEvent.opType)} LOAs | ${calendarEvent.title}`)
        .setDescription(
            `${buildDiscordTimestamp(calendarEvent.startUtc)} (${buildDiscordRelativeTimestamp(calendarEvent.startUtc)})`,
        )
        .setColor(0xe74c3c)
        .setFooter({ text: `Total LOAs: ${entries.length}` })
        .setTimestamp();

    if (entries.length === 0) {
        embed.addFields({ name: "Status", value: "No LOAs submitted yet.", inline: false });
        return embed;
    }

    for (const assignment of sortedAssignments) {
        const members = grouped.get(assignment) ?? [];
        const lines = members.map(formatLoaBoardLine);
        const squadName = assignment;
        const fieldName = squadEmojiTitles.get(squadName) ?? assignment;

        embed.addFields({
            name: fieldName,
            value: joinLoaBoardLines(lines),
            inline: false,
        });
    }

    return embed;
}

async function syncLoaBoardMessage(
    loaChannel: TextChannel,
    opEventId: string,
    calendarEvent: OpEventSnapshot,
    guild: Guild,
    roleMappings: IRoleMappings,
    preloadedEntries?: LoaBoardEntry[],
): Promise<void> {
    await runLoaBoardSync(opEventId, async () => {
        const embed = await buildLoaBoardEmbed(calendarEvent, opEventId, guild, roleMappings, preloadedEntries);

        const event = await prisma.bd_op_event.findUnique({
            where: { id: opEventId },
            select: { discordLoaBoardMessageId: true },
        });

        const boardMessageId = event?.discordLoaBoardMessageId?.trim();
        if (boardMessageId && !isPostingSentinel(boardMessageId)) {
            try {
                const message = await loaChannel.messages.fetch(boardMessageId);
                await message.edit({ embeds: [embed] });
                return;
            } catch (err) {
                if (!isUnknownDiscordMessageError(err)) throw err;
                Logger.logEvent("MainOpLoa", "LOA board message missing; posting a new board", {
                    opEventId,
                    boardMessageId,
                });
            }
        }

        // Stuck sentinel (crash mid-post): clear and reclaim so board sync can continue.
        if (boardMessageId === LOA_BOARD_CLAIM_SENTINEL) {
            await prisma.bd_op_event
                .updateMany({
                    where: { id: opEventId, discordLoaBoardMessageId: LOA_BOARD_CLAIM_SENTINEL },
                    data: { discordLoaBoardMessageId: null },
                })
                .catch(() => undefined);
            Logger.logEvent("MainOpLoa", "Cleared stuck LOA board posting claim", { opEventId });
        }

        const claimWhere =
            boardMessageId && !isPostingSentinel(boardMessageId)
                ? {
                      id: opEventId,
                      OR: [
                          { discordLoaBoardMessageId: null },
                          { discordLoaBoardMessageId: boardMessageId },
                      ],
                  }
                : { id: opEventId, discordLoaBoardMessageId: null };

        const claimed = await prisma.bd_op_event.updateMany({
            where: claimWhere,
            data: { discordLoaBoardMessageId: LOA_BOARD_CLAIM_SENTINEL },
        });
        if (claimed.count === 0) {
            const latest = await prisma.bd_op_event.findUnique({
                where: { id: opEventId },
                select: { discordLoaBoardMessageId: true },
            });
            const latestId = latest?.discordLoaBoardMessageId?.trim();
            if (latestId && !isPostingSentinel(latestId)) {
                try {
                    const message = await loaChannel.messages.fetch(latestId);
                    await message.edit({ embeds: [embed] });
                } catch {
                    // Another sync pass will reconcile.
                }
            } else if (latestId === LOA_BOARD_CLAIM_SENTINEL) {
                // Concurrent claim in this process — queue serializes; yield to the other run.
                return;
            }
            return;
        }

        try {
            const message = await loaChannel.send({ embeds: [embed] });
            await prisma.bd_op_event.update({
                where: { id: opEventId },
                data: { discordLoaBoardMessageId: message.id },
            });
        } catch (err) {
            await prisma.bd_op_event
                .updateMany({
                    where: { id: opEventId, discordLoaBoardMessageId: LOA_BOARD_CLAIM_SENTINEL },
                    data: { discordLoaBoardMessageId: null },
                })
                .catch(() => undefined);
            throw err;
        }
    });
}

function buildTimeFieldFromEvent(event: OpEventSnapshot): string {
    return (
        `${buildDiscordTimestamp(event.startUtc)} - ${buildDiscordTimestamp(event.endUtc)}\n` +
        `🕒 ${buildDiscordRelativeTimestamp(event.startUtc)}\n` +
        `Eastern: ${formatEasternDateTime(event.startUtc)} – ${formatEasternDateTime(event.endUtc)}`
    );
}

function regionTitle(region: OpRegion | null, title: string): string {
    return region ? `${region} ${title}` : title;
}

function postContextFromMainEvent(event: OpEventSnapshot): SignupPostContext {
    const region = resolveOpRegion(event);
    return {
        kind: "main",
        opEventId: event.id,
        region,
        title: regionTitle(region, `Main OP | ${event.title}`),
        description: event.description?.trim() || "The biweekly operations for the Black Dagger Company",
        timeFieldValue: buildTimeFieldFromEvent(event),
        color: 0xf39c12,
        eventStartUtc: event.startUtc,
        eventEndUtc: event.endUtc,
        loaEnabled: true,
        flatAttendance: false,
    };
}

function postContextFromFunEvent(event: OpEventSnapshot): SignupPostContext {
    const region = resolveOpRegion(event);
    return {
        kind: "fun",
        opEventId: event.id,
        region,
        title: regionTitle(region, `Fun OP | ${event.title}`),
        description: event.description?.trim() || "",
        timeFieldValue: buildTimeFieldFromEvent(event),
        color: 0x2ecc71,
        eventStartUtc: event.startUtc,
        eventEndUtc: event.endUtc,
        loaEnabled: false,
        flatAttendance: false,
    };
}

function resolveSignupCloseAtMs(
    postContext?: SignupPostContext,
    calendarEvent?: OpEventSnapshot | null,
): number | undefined {
    const endUtc = calendarEvent?.endUtc ?? postContext?.eventEndUtc;
    return endUtc?.getTime();
}

function getSignupEntries(signupStore: SignupStore, messageId: string): SignupEntry[] {
    const entries = signupStore.get(messageId) ?? [];
    return [...entries].sort((a, b) => a.signedAt - b.signedAt);
}

async function ensurePostContextForMessage(messageId: string): Promise<SignupPostContext | null> {
    const cached = signupPostContextStore.get(messageId);
    if (cached) return cached;

    const event = await prisma.bd_op_event.findFirst({
        where: { discordSignupMessageId: messageId },
        select: opEventSelect,
    });
    if (!event) return null;

    const ctx =
        event.opType === OpType.FUN_OPERATION
            ? postContextFromFunEvent(event)
            : postContextFromMainEvent(event);

    signupPostContextStore.set(messageId, ctx);
    return ctx;
}

async function resolveSignupEntries(
    messageId: string,
    postContext: SignupPostContext | undefined,
    signupStore: SignupStore,
    rosterFromStore = false,
): Promise<SignupEntry[]> {
    if (rosterFromStore && signupStore.has(messageId)) {
        return getSignupEntries(signupStore, messageId);
    }

    if (postContext?.opEventId) {
        const entries = await readSignupEntries(prisma, postContext.opEventId);
        signupStore.set(messageId, entries);
        return entries;
    }

    return getSignupEntries(signupStore, messageId);
}

async function addSignupRecord(opEventId: string, internalUserId: string, signedAt: Date): Promise<void> {
    await prisma.bd_op_signup.upsert({
        where: {
            opEventId_userId: { opEventId, userId: internalUserId },
        },
        create: { opEventId, userId: internalUserId, signedAt },
        update: { signedAt },
    });
}

async function removeSignupRecord(opEventId: string, internalUserId: string): Promise<void> {
    await prisma.bd_op_signup.deleteMany({
        where: { opEventId, userId: internalUserId },
    });
}

function removeSignupFromMemory(signupStore: SignupStore, messageId: string, userId: string): void {
    const entries = signupStore.get(messageId);
    if (!entries) return;
    signupStore.set(
        messageId,
        entries.filter((e) => e.userId !== userId),
    );
}

async function removeSignupForUser(
    signupStore: SignupStore,
    messageId: string,
    discordUserId: string,
    opEventId?: string,
    internalUserId?: string,
): Promise<void> {
    removeSignupFromMemory(signupStore, messageId, discordUserId);
    if (opEventId && internalUserId) {
        await removeSignupRecord(opEventId, internalUserId);
    }
}

function resolveSignupExpiresAt(
    messageId: string,
    message?: Message,
    postContext?: SignupPostContext,
    calendarEvent?: OpEventSnapshot | null,
): number {
    const stored = mainOpSignupExpiryStore.get(messageId);
    if (stored !== undefined) return stored;
    if (postContext?.signupClosesAt) return postContext.signupClosesAt;
    const eventEndMs = resolveSignupCloseAtMs(postContext, calendarEvent);
    if (eventEndMs !== undefined) return eventEndMs;
    if (message) return message.createdTimestamp + SIGNUP_FALLBACK_DURATION_MS;
    return Date.now();
}

function areSignupsOpen(
    messageId: string,
    message?: Message,
    postContext?: SignupPostContext,
    calendarEvent?: OpEventSnapshot | null,
): boolean {
    return Date.now() < resolveSignupExpiresAt(messageId, message, postContext, calendarEvent);
}

function buildEphemeralUnAttendComponents(announcementMessageId: string): ActionRowBuilder<ButtonBuilder>[] {
    return [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId(`${MAINOP_UNATTEND_BUTTON_PREFIX}${announcementMessageId}`)
                .setLabel("UnAttend")
                .setStyle(ButtonStyle.Secondary),
        ),
    ];
}

function buildEphemeralUnLoaComponents(announcementMessageId: string): ActionRowBuilder<ButtonBuilder>[] {
    return [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId(`${MAINOP_UNLOA_BUTTON_PREFIX}${announcementMessageId}`)
                .setLabel("UnLOA")
                .setStyle(ButtonStyle.Secondary),
        ),
    ];
}

/** @deprecated Use {@link removeSignupForUser} when an opEventId is available. */
function removeSignup(signupStore: SignupStore, messageId: string, userId: string): void {
    removeSignupFromMemory(signupStore, messageId, userId);
}

async function resolveMemberDisplayName(guild: Guild, userId: string): Promise<string> {
    try {
        const guildMember = await guild.members.fetch(userId);
        return guildMember.nickname ?? guildMember.displayName ?? guildMember.user.username;
    } catch {
        return `<@${userId}>`;
    }
}

interface SignupRosterEntry {
    displayName: string;
    assignment: string | null | undefined;
    timezone: CompanyTimezone | null;
}

async function resolveSignupRosterData(
    guild: Guild,
    entries: SignupEntry[],
): Promise<Map<string, SignupRosterEntry>> {
    const roster = new Map<string, SignupRosterEntry>();
    if (entries.length === 0) return roster;

    const discordIds = [...new Set(entries.map((e) => e.userId))];
    const dbUsers = await prisma.user.findMany({
        where: { discordId: { in: discordIds } },
        select: {
            discordId: true,
            bd_servicerecord: { select: { Assignment: true, Timezone: true } },
        },
    });

    const dbUserByDiscordId = new Map<string, (typeof dbUsers)[number]>();
    for (const user of dbUsers) {
        if (user.discordId) {
            dbUserByDiscordId.set(user.discordId, user);
        }
    }

    await Promise.all(
        discordIds.map(async (discordId) => {
            const dbUser = dbUserByDiscordId.get(discordId);
            roster.set(discordId, {
                displayName: await resolveMemberDisplayName(guild, discordId),
                assignment: dbUser?.bd_servicerecord?.Assignment,
                timezone: dbUser?.bd_servicerecord?.Timezone === "EU" ? "EU" : dbUser?.bd_servicerecord ? "NA" : null,
            });
        }),
    );

    return roster;
}

function assignmentKeyForSquadEmoji(squadName: string, region: OpRegion | null): string {
    const company = region === "EU" ? "Bravo" : "Alpha";
    if (/^unslotted$/i.test(squadName)) return `Unslotted - ${company}`;
    if (/^reserves?$/i.test(squadName)) return `Reserves - ${company}`;
    if (/^1st platoon command$/i.test(squadName)) return `1st Platoon Command - ${company}`;
    if (/^2nd platoon command$/i.test(squadName)) return `2nd Platoon Command - ${company}`;
    return squadMappings.squadToAssignmentKey[squadName] ?? squadName;
}

function resolveRoleIdForAssignment(roleMappings: IRoleMappings, assignmentKey: string): string | null {
    const mapped = roleMappings.assignments[assignmentKey];
    if (!mapped) return null;
    if (Array.isArray(mapped)) return mapped[0] ?? null;
    return mapped;
}

async function formatRolePrefix(guild: Guild, roleId: string): Promise<string> {
    try {
        const role: Role | null = await guild.roles.fetch(roleId);
        if (!role) return "";
        if (role.unicodeEmoji) return `${role.unicodeEmoji} `;
        if (role.iconURL()) return "";
    } catch {
        // fall through
    }
    return "";
}

async function buildSquadEmojiTitleMap(
    guild: Guild,
    roleMappings: IRoleMappings,
    guildEmojis?: Collection<string, GuildEmoji>,
    region: OpRegion | null = null,
): Promise<Map<string, string>> {
    const map = new Map<string, string>();

    for (const squadName of allSquadNames()) {
        const companyRegion = (Object.keys(COMPANY_LABEL_BY_REGION) as OpRegion[]).find(
            (key) => COMPANY_LABEL_BY_REGION[key] === squadName,
        );
        if (companyRegion) {
            const companyRoleId = firstMappedRoleId(roleMappings.timezones, companyRegion);
            const companyPrefix = companyRoleId ? await formatRolePrefix(guild, companyRoleId) : "";
            map.set(squadName, companyPrefix ? `${companyPrefix}${squadName}` : squadName);
            continue;
        }

        const assignmentKey = assignmentKeyForSquadEmoji(squadName, region);
        const roleId = resolveRoleIdForAssignment(roleMappings, assignmentKey);
        if (roleId) {
            const prefix = await formatRolePrefix(guild, roleId);
            if (prefix) {
                map.set(squadName, `${prefix}${squadName}`);
                continue;
            }
        }

        const emojiEntries = Object.entries(squadMappings.squadEmoji ?? {});
        const emojiMatch = emojiEntries.find(([, targetSquad]) => targetSquad === squadName);
        if (emojiMatch) {
            const [emojiName] = emojiMatch;
            map.set(squadName, formatGuildEmojiLabel(emojiName, squadName, guildEmojis));
            continue;
        }

        map.set(squadName, squadName);
    }

    return map;
}

async function buildOpEmbed(
    messageId: string,
    signupStore: SignupStore,
    guild: Guild,
    expiresAtMs: number,
    roleMappings: IRoleMappings,
    calendarEvent: OpEventSnapshot | null,
    defaultOpImageUrl: string = DEFAULT_OP_IMAGE_URL,
    rosterFromStore = false,
): Promise<EmbedBuilder> {
    const postContext =
        signupPostContextStore.get(messageId) ?? (await ensurePostContextForMessage(messageId)) ?? undefined;
    const entries = await resolveSignupEntries(messageId, postContext, signupStore, rosterFromStore);
    const rosterTotal = entries.length + countZeusSlots(calendarEvent);

    const embed = new EmbedBuilder()
        .setTitle(postContext?.title ?? "Op Day!")
        .setDescription(postContext?.description ?? "The biweekly operations for the Black Dagger Company")
        .setColor(postContext?.color ?? 0xf39c12)
        .setFooter({ text: `Total signups: ${rosterTotal}` })
        .setTimestamp();

    const imageUrl = resolveOpEmbedImageUrl(calendarEvent, defaultOpImageUrl);
    if (imageUrl) {
        embed.setImage(imageUrl);
    }

    const signupCloseMs = resolveSignupCloseAtMs(postContext, calendarEvent) ?? expiresAtMs;
    embed.addFields(
        { name: "Time", value: postContext?.timeFieldValue ?? "TBD", inline: false },
        {
            name: "Signups close",
            value: buildDiscordRelativeTimestamp(new Date(signupCloseMs)),
            inline: false,
        },
    );

    let guildEmojis: Collection<string, GuildEmoji> | undefined;
    try {
        guildEmojis = await guild.emojis.fetch();
    } catch {
        guildEmojis = undefined;
    }

    const zeusField = buildZeusEmbedField(calendarEvent, guildEmojis);
    if (zeusField) {
        embed.addFields({ name: zeusField.name, value: zeusField.value, inline: false });
    }

    const rosterData = await resolveSignupRosterData(guild, entries);

    if (postContext?.flatAttendance) {
        const lines: string[] = [];
        for (const entry of entries) {
            const displayName = rosterData.get(entry.userId)?.displayName ?? `<@${entry.userId}>`;
            lines.push(`> ${displayName}`);
        }
        embed.addFields({
            name: "Who's coming",
            value: lines.length > 0 ? lines.join("\n") : "No signups yet.",
            inline: false,
        });
        return embed;
    }

    const region = (calendarEvent ? resolveOpRegion(calendarEvent) : null) ?? postContext?.region ?? null;
    const squadMembers = new Map<string, string[]>();
    const squadEmojiTitles = await buildSquadEmojiTitleMap(guild, roleMappings, guildEmojis, region);
    const squadOrder = squadOrderForSignup(region);

    for (const squadName of squadOrder) {
        squadMembers.set(squadName, []);
    }

    for (const entry of entries) {
        const roster = rosterData.get(entry.userId);
        const squadName = signupSquadName(roster?.assignment, roster?.timezone, region);
        const displayName = roster?.displayName ?? `<@${entry.userId}>`;

        if (!squadMembers.has(squadName)) {
            squadMembers.set(squadName, []);
        }
        squadMembers.get(squadName)!.push(`> ${displayName}`);
    }

    const displayedSquads = new Set<string>(squadOrder);
    for (const [squadName] of squadMembers) {
        displayedSquads.add(squadName);
    }

    const orderedSquads = [
        ...squadOrder,
        ...Array.from(displayedSquads).filter((name) => !squadOrder.includes(name)),
    ];

    for (const squadName of orderedSquads) {
        const members = squadMembers.get(squadName) ?? [];
        const squadTitle = squadEmojiTitles.get(squadName) ?? squadName;
        embed.addFields({
            name: `${squadTitle} (${members.length})`,
            value: fitEmbedLines(members, "No signups yet."),
            inline: true,
        });
    }

    return embed;
}

async function buildSignupRosterExportEmbed(
    guild: Guild,
    calendarEvent: OpEventSnapshot,
    roleMappings: IRoleMappings,
    announcementUrl: string | null,
): Promise<{ embed: EmbedBuilder; signupCount: number }> {
    const rows = await prisma.bd_op_signup.findMany({
        where: { opEventId: calendarEvent.id },
        orderBy: { signedAt: "asc" },
        select: {
            signedAt: true,
            User: {
                select: {
                    discordId: true,
                    bd_servicerecord: { select: { Assignment: true, Timezone: true } },
                },
            },
        },
    });

    const entries: SignupEntry[] = [];
    const rosterByDiscordId = new Map<string, { assignment: string | null | undefined; timezone: CompanyTimezone | null }>();
    for (const row of rows) {
        const discordId = row.User.discordId;
        if (!discordId) continue;
        entries.push({ userId: discordId, signedAt: row.signedAt.getTime() });
        const record = row.User.bd_servicerecord;
        rosterByDiscordId.set(discordId, {
            assignment: record?.Assignment,
            timezone: record ? (record.Timezone === "EU" ? "EU" : "NA") : null,
        });
    }

    const rosterTotal = entries.length + countZeusSlots(calendarEvent);
    const opLabel =
        calendarEvent.opType === OpType.FUN_OPERATION
            ? `Fun OP | ${calendarEvent.title}`
            : calendarEvent.opType === OpType.CAMPAIGN
              ? `Campaign OP | ${calendarEvent.title}`
              : `Main OP | ${calendarEvent.title}`;

    const descriptionParts = [
        `${buildDiscordTimestamp(calendarEvent.startUtc)} – ${buildDiscordTimestamp(calendarEvent.endUtc)}`,
    ];
    if (announcementUrl) {
        descriptionParts.push(`[View announcement](${announcementUrl})`);
    }

    const embed = new EmbedBuilder()
        .setTitle(`Signup roster export | ${opLabel}`)
        .setDescription(descriptionParts.join("\n"))
        .setColor(0x3498db)
        .setFooter({ text: `Final roster: ${rosterTotal} (${entries.length} signup(s) + ${countZeusSlots(calendarEvent)} Zeus)` })
        .setTimestamp();

    let guildEmojis: Collection<string, GuildEmoji> | undefined;
    try {
        guildEmojis = await guild.emojis.fetch();
    } catch {
        guildEmojis = undefined;
    }

    const zeusField = buildZeusEmbedField(calendarEvent, guildEmojis);
    if (zeusField) {
        embed.addFields({ name: zeusField.name, value: zeusField.value, inline: false });
    }

    if (entries.length === 0) {
        embed.addFields({
            name: "Signups",
            value: "No player signups were recorded for this operation.",
            inline: false,
        });
        return { embed, signupCount: 0 };
    }

    const rosterData = new Map<string, SignupRosterEntry>();
    await Promise.all(
        entries.map(async (entry) => {
            const roster = rosterByDiscordId.get(entry.userId);
            rosterData.set(entry.userId, {
                displayName: await resolveMemberDisplayName(guild, entry.userId),
                assignment: roster?.assignment,
                timezone: roster?.timezone ?? null,
            });
        }),
    );
    const region = resolveOpRegion(calendarEvent);
    const squadMembers = new Map<string, string[]>();
    const squadEmojiTitles = await buildSquadEmojiTitleMap(guild, roleMappings, guildEmojis, region);
    const squadOrder = squadOrderForSignup(region);

    for (const squadName of squadOrder) {
        squadMembers.set(squadName, []);
    }

    for (const entry of entries) {
        const roster = rosterData.get(entry.userId);
        const squadName = signupSquadName(roster?.assignment, roster?.timezone, region);
        const displayName = roster?.displayName ?? `<@${entry.userId}>`;
        if (!squadMembers.has(squadName)) {
            squadMembers.set(squadName, []);
        }
        squadMembers.get(squadName)!.push(`> ${displayName}`);
    }

    const displayedSquads = new Set<string>(squadOrder);
    for (const [squadName] of squadMembers) {
        displayedSquads.add(squadName);
    }

    const orderedSquads = [
        ...squadOrder,
        ...Array.from(displayedSquads).filter((name) => !squadOrder.includes(name)),
    ];

    for (const squadName of orderedSquads) {
        const members = squadMembers.get(squadName) ?? [];
        if (members.length === 0) continue;
        const squadTitle = squadEmojiTitles.get(squadName) ?? squadName;
        embed.addFields({
            name: `${squadTitle} (${members.length})`,
            value: fitEmbedLines(members, "No signups yet."),
            inline: true,
        });
    }

    return { embed, signupCount: entries.length };
}

async function postSignupRosterExportIfNeeded(
    opEventId: string,
    guild: Guild,
    config: IConfig,
    calendarEvent: OpEventSnapshot,
    announcementMessageId?: string,
): Promise<boolean> {
    const logsChannelId = config.channels.logs.trim();
    if (!logsChannelId) {
        Logger.logEvent("MainOp", "Signup roster export skipped — logs channel not configured", { opEventId });
        return false;
    }

    const claimed = await prisma.bd_op_event.updateMany({
        where: { id: opEventId, signupRosterExportedAt: null },
        data: { signupRosterExportedAt: new Date() },
    });
    if (claimed.count === 0) return false;

    const logsChannel = await guild.channels.fetch(logsChannelId).catch(() => null);
    if (!(logsChannel instanceof TextChannel)) {
        await prisma.bd_op_event.update({
            where: { id: opEventId },
            data: { signupRosterExportedAt: null },
        });
        Logger.logEvent("MainOp", "Signup roster export skipped — logs channel unavailable", { opEventId });
        return false;
    }

    let announcementUrl: string | null = null;
    if (announcementMessageId) {
        const announcementsChannelId = announcementsChannelIdForRegion(
            config,
            resolveOpRegion(calendarEvent),
        );
        if (announcementsChannelId) {
            announcementUrl = messageUrl(guild.id, announcementsChannelId, announcementMessageId);
        }
    }

    try {
        const { embed, signupCount } = await buildSignupRosterExportEmbed(
            guild,
            calendarEvent,
            config.roleMappings,
            announcementUrl,
        );
        await logsChannel.send({ embeds: [embed] });

        Logger.logEvent("MainOp", "Signup roster exported to logs", { opEventId, signupCount });
        return true;
    } catch (err) {
        await prisma.bd_op_event.update({
            where: { id: opEventId },
            data: { signupRosterExportedAt: null },
        });
        Logger.logError("SignupRosterExport", err);
        return false;
    }
}

function buildSignupComponents(signupsOpen: boolean, loaEnabled: boolean): ActionRowBuilder<ButtonBuilder>[] {
    const row = new ActionRowBuilder<ButtonBuilder>();
    row.addComponents(
        new ButtonBuilder()
            .setCustomId(MAINOP_SIGNUP_BUTTON_ID)
            .setLabel(signupsOpen ? "Sign Up" : "Signups Closed")
            .setStyle(signupsOpen ? ButtonStyle.Success : ButtonStyle.Secondary)
            .setDisabled(!signupsOpen),
    );
    if (loaEnabled) {
        row.addComponents(
            new ButtonBuilder()
                .setCustomId(MAINOP_LOA_BUTTON_ID)
                .setLabel("LOA")
                .setStyle(ButtonStyle.Danger),
        );
    }
    return [row];
}

async function persistSignupMessageId(opEventId: string, messageId: string): Promise<void> {
    opEventPostedMessageStore.set(opEventId, messageId);
    try {
        await prisma.bd_op_event.update({
            where: { id: opEventId },
            data: { discordSignupMessageId: messageId },
        });
    } catch (err) {
        Logger.logError("PersistSignupMessageId", err);
    }
}

async function refreshSignupAnnouncementMessage(
    message: Message,
    messageId: string,
    signupStore: SignupStore,
    guild: Guild,
    config: IConfig,
    hints?: { calendarEvent?: OpEventSnapshot | null; rosterFromStore?: boolean },
): Promise<void> {
    await runAnnouncementMessageEdit(messageId, async () => {
        const postContext =
            signupPostContextStore.get(messageId) ?? (await ensurePostContextForMessage(messageId));
        if (!postContext) return;

        const calendarEvent =
            hints && "calendarEvent" in hints
                ? hints.calendarEvent ?? null
                : postContext.opEventId
                  ? await fetchCalendarEventForContext(postContext)
                  : null;
        const expiresAt = resolveSignupExpiresAt(messageId, message, postContext, calendarEvent);
        const signupsOpen = areSignupsOpen(messageId, message, postContext, calendarEvent);
        const embed = await buildOpEmbed(
            messageId,
            signupStore,
            guild,
            expiresAt,
            config.roleMappings,
            calendarEvent,
            config.operations.defaultOpImageUrl,
            hints?.rosterFromStore ?? false,
        );
        const components = buildSignupComponents(signupsOpen, postContext.loaEnabled);
        await message.edit({ embeds: [embed], components });
    });
}

async function syncLoaBoardForOp(
    opEventId: string,
    guild: Guild,
    config: IConfig,
    hints?: { calendarEvent?: OpEventSnapshot | null; entries?: LoaBoardEntry[] },
): Promise<void> {
    const loaChannelId = config.channels.loa.trim();
    if (!loaChannelId) return;

    const calendarEvent =
        hints && "calendarEvent" in hints
            ? hints.calendarEvent ?? null
            : await prisma.bd_op_event.findUnique({
                  where: { id: opEventId },
                  select: opEventSelect,
              });
    if (!calendarEvent) return;

    const loaChannel = await guild.channels.fetch(loaChannelId).catch(() => null);
    if (!(loaChannel instanceof TextChannel)) return;

    await syncLoaBoardMessage(loaChannel, opEventId, calendarEvent, guild, config.roleMappings, hints?.entries);
}

async function clearUserSignup(
    signupStore: SignupStore,
    messageId: string,
    discordUserId: string,
    opEventId?: string,
): Promise<{ status: "no_record" } | { status: "absent" } | { status: "removed" }> {
    const inMemory = (signupStore.get(messageId) ?? []).some((entry) => entry.userId === discordUserId);

    if (!opEventId) {
        const dbUser = await prisma.user.findUnique({
            where: { discordId: discordUserId },
            select: { bd_servicerecord: { select: { id: true } } },
        });
        if (!dbUser?.bd_servicerecord) return { status: "no_record" };
        if (!inMemory) return { status: "absent" };
        removeSignupFromMemory(signupStore, messageId, discordUserId);
        return { status: "removed" };
    }

    const removed = await prisma.$transaction(async (tx) => {
        const dbUser = await tx.user.findUnique({
            where: { discordId: discordUserId },
            select: { bd_servicerecord: { select: { id: true } } },
        });
        if (!dbUser?.bd_servicerecord) return "no_record" as const;
        const deleted = await tx.bd_op_signup.deleteMany({
            where: { opEventId, User: { discordId: discordUserId } },
        });
        if (deleted.count === 0) return "absent" as const;
        return "removed" as const;
    });

    if (removed === "removed" || (removed === "absent" && inMemory)) {
        removeSignupFromMemory(signupStore, messageId, discordUserId);
        return { status: "removed" };
    }
    return removed === "no_record" ? { status: "no_record" } : { status: "absent" };
}

async function retractUserOpLoa(opEventId: string, discordUserId: string): Promise<OpEventSnapshot | null> {
    return prisma.$transaction(async (tx) => {
        const deleted = await tx.bd_op_loa.deleteMany({
            where: { opEventId, User: { discordId: discordUserId } },
        });
        if (deleted.count === 0) return null;
        return tx.bd_op_event.findUnique({
            where: { id: opEventId },
            select: opEventSelect,
        });
    });
}

type OpSignupCommit =
    | { status: "no_record" }
    | { status: "unlinked" }
    | { status: "closed"; event: OpEventSnapshot; postContext: SignupPostContext }
    | { status: "already"; event: OpEventSnapshot; postContext: SignupPostContext; entries: SignupEntry[] }
    | {
          status: "signed";
          event: OpEventSnapshot;
          postContext: SignupPostContext;
          timezone: string | null;
          loaRemoved: boolean;
      };

/** Reads and writes for one signup click. Discord updates stay outside this transaction. */
async function commitOpSignup(input: {
    discordId: string;
    messageId: string;
    message: Message;
    cached: SignupPostContext | null;
    now: Date;
}): Promise<OpSignupCommit> {
    return prisma.$transaction(async (tx) => {
        const dbUser = await tx.user.findUnique({
            where: { discordId: input.discordId },
            select: { id: true, bd_servicerecord: { select: { Timezone: true } } },
        });
        if (!dbUser?.bd_servicerecord) return { status: "no_record" };

        const event = input.cached?.opEventId
            ? await tx.bd_op_event.findUnique({
                  where: { id: input.cached.opEventId },
                  select: opEventSelect,
              })
            : await tx.bd_op_event.findFirst({
                  where: { discordSignupMessageId: input.messageId },
                  select: opEventSelect,
              });
        if (!event) return { status: "unlinked" };

        const postContext =
            input.cached ??
            (event.opType === OpType.FUN_OPERATION ? postContextFromFunEvent(event) : postContextFromMainEvent(event));
        if (!areSignupsOpen(input.messageId, input.message, postContext, event)) {
            return { status: "closed", event, postContext };
        }

        const entries = await readSignupEntries(tx, event.id);
        if (entries.some((entry) => entry.userId === input.discordId)) {
            return { status: "already", event, postContext, entries };
        }

        await tx.bd_op_signup.upsert({
            where: { opEventId_userId: { opEventId: event.id, userId: dbUser.id } },
            create: { opEventId: event.id, userId: dbUser.id, signedAt: input.now },
            update: { signedAt: input.now },
        });
        const loaDeleted = await tx.bd_op_loa.deleteMany({
            where: { opEventId: event.id, userId: dbUser.id },
        });
        return {
            status: "signed",
            event,
            postContext,
            timezone: dbUser.bd_servicerecord.Timezone,
            loaRemoved: loaDeleted.count > 0,
        };
    });
}

async function lockMainOpMessage(
    message: Message,
    signupStore: SignupStore,
    guild: Guild,
    config: IConfig,
    calendarEvent: OpEventSnapshot | null,
    rosterFromStore = false,
): Promise<void> {
    const messageId = message.id;
    const timeoutHandle = mainOpSignupTimeoutStore.get(messageId);
    if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        mainOpSignupTimeoutStore.delete(messageId);
    }

    const postContext =
        signupPostContextStore.get(messageId) ?? (await ensurePostContextForMessage(messageId));
    const expiresAt =
        resolveSignupCloseAtMs(postContext ?? undefined, calendarEvent) ??
        mainOpSignupExpiryStore.get(messageId) ??
        Date.now();

    await runAnnouncementMessageEdit(messageId, async () => {
        try {
            const embed = await buildOpEmbed(
                messageId,
                signupStore,
                guild,
                expiresAt,
                config.roleMappings,
                calendarEvent,
                config.operations.defaultOpImageUrl,
                rosterFromStore,
            );
            const components = buildSignupComponents(false, postContext?.loaEnabled ?? false);
            await message.edit({ embeds: [embed], components });
            Logger.logEvent("MainOp", "Signup period ended", { messageId });
        } catch (err) {
            Logger.logError("MainOpLock", err);
        }
    });

    signupStore.set(messageId, []);

    const opEventId = postContext?.opEventId ?? calendarEvent?.id;
    if (opEventId && calendarEvent) {
        await postSignupRosterExportIfNeeded(opEventId, guild, config, calendarEvent, messageId);
    }

    mainOpSignupExpiryStore.delete(messageId);
    if (postContext) {
        signupPostContextStore.set(messageId, { ...postContext, signupClosesAt: Date.now() });
    }
}

function scheduleMainOpLock(
    message: Message,
    expiresAt: number,
    signupStore: SignupStore,
    guild: Guild,
    config: IConfig,
    calendarEvent: OpEventSnapshot | null,
): void {
    const messageId = message.id;
    const existingTimeout = mainOpSignupTimeoutStore.get(messageId);
    if (existingTimeout) {
        clearTimeout(existingTimeout);
        mainOpSignupTimeoutStore.delete(messageId);
    }

    const remainingMs = Math.max(0, expiresAt - Date.now());
    const delayMs = Math.min(remainingMs, MAX_SET_TIMEOUT_MS);
    const timeoutHandle = setTimeout(async () => {
        if (remainingMs > MAX_SET_TIMEOUT_MS) {
            scheduleMainOpLock(message, expiresAt, signupStore, guild, config, calendarEvent);
            return;
        }
        await lockMainOpMessage(message, signupStore, guild, config, calendarEvent);
    }, delayMs);

    mainOpSignupTimeoutStore.set(messageId, timeoutHandle);
}

async function fetchCalendarEventForContext(ctx: SignupPostContext): Promise<OpEventSnapshot | null> {
    if (!ctx.opEventId) return null;
    return prisma.bd_op_event.findUnique({
        where: { id: ctx.opEventId },
        select: opEventSelect,
    });
}

export type PostOpResult =
    | { status: "posted"; message: Message }
    | { status: "already_posted"; messageUrl: string }
    | { status: "no_event" }
    | { status: "no_channel" };

function firstMappedRoleId(
    map: Record<string, string | string[]> | undefined,
    key: string,
): string | null {
    if (!map) return null;
    const mapped = map[key];
    if (!mapped) return null;
    if (Array.isArray(mapped)) return mapped[0] ?? null;
    return mapped;
}

function buildSignupAnnouncementPingPayload(
    config: IConfig,
    kind: OpPostKind,
    region: OpRegion | null,
): { content?: string; allowedMentions?: { roles: string[] } } {
    const companyRoleId =
        kind === "gamenight" ? null : firstMappedRoleId(config.roleMappings.timezones, region ?? "");
    const roleIds = companyRoleId
        ? [companyRoleId]
        : (config.operations.signupAnnouncementPingRoleIds[kind] ?? []);
    if (roleIds.length === 0) return {};
    return {
        content: roleIds.map((id) => `<@&${id}>`).join(" "),
        allowedMentions: { roles: roleIds },
    };
}

async function sendOpSignupMessage(
    channel: TextChannel,
    signupStore: SignupStore,
    postContext: SignupPostContext,
    config: IConfig,
    calendarEvent: OpEventSnapshot | null,
    claimToken?: string | null,
): Promise<Message> {
    const expiresAt =
        resolveSignupCloseAtMs(postContext, calendarEvent) ?? Date.now() + SIGNUP_FALLBACK_DURATION_MS;
    const placeholderId = `pending-${randomUUID()}`;
    mainOpSignupExpiryStore.set(placeholderId, expiresAt);
    signupPostContextStore.set(placeholderId, postContext);

    const embed = await buildOpEmbed(
        placeholderId,
        signupStore,
        channel.guild,
        expiresAt,
        config.roleMappings,
        calendarEvent,
        config.operations.defaultOpImageUrl,
    );
    const components = buildSignupComponents(Date.now() < expiresAt, postContext.loaEnabled);
    const pingPayload = buildSignupAnnouncementPingPayload(config, postContext.kind, postContext.region ?? null);

    const message = await channel.send({
        ...pingPayload,
        embeds: [embed],
        components,
    });

    if (postContext.opEventId && claimToken) {
        const latest = await prisma.bd_op_event.findUnique({
            where: { id: postContext.opEventId },
            select: { discordSignupMessageId: true },
        });
        const stored = latest?.discordSignupMessageId?.trim();
        const lostClaim =
            stored !== claimToken &&
            (isSignupPostClaimSentinel(stored) || (Boolean(stored) && stored !== message.id));
        if (lostClaim) {
            await message.delete().catch(() => undefined);
            mainOpSignupExpiryStore.delete(placeholderId);
            signupPostContextStore.delete(placeholderId);
            throw new Error(
                `Signup post claim lost after Discord send (opEventId=${postContext.opEventId}); deleted duplicate message`,
            );
        }
    }

    signupStore.set(message.id, []);
    mainOpSignupExpiryStore.set(message.id, expiresAt);
    signupPostContextStore.set(message.id, { ...postContext, signupClosesAt: expiresAt });
    mainOpSignupExpiryStore.delete(placeholderId);
    signupPostContextStore.delete(placeholderId);

    if (postContext.opEventId) {
        await persistSignupMessageId(postContext.opEventId, message.id);
    }

    scheduleMainOpLock(message, expiresAt, signupStore, channel.guild, config, calendarEvent);
    return message;
}

function messageUrl(guildId: string, channelId: string, messageId: string): string {
    return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

async function findExistingPostForEvent(
    channel: TextChannel,
    opEventId: string,
): Promise<string | null> {
    const event = await prisma.bd_op_event.findUnique({
        where: { id: opEventId },
        select: { discordSignupMessageId: true },
    });

    const candidateIds = [
        event?.discordSignupMessageId?.trim(),
        opEventPostedMessageStore.get(opEventId),
    ]
        .filter((id): id is string => Boolean(id) && !isPostingSentinel(id));

    for (const messageId of [...new Set(candidateIds)]) {
        try {
            await channel.messages.fetch(messageId);
            opEventPostedMessageStore.set(opEventId, messageId);
            return messageUrl(channel.guildId, channel.id, messageId);
        } catch (err) {
            if (!isUnknownDiscordMessageError(err)) {
                Logger.logError("FindExistingPostForEvent", err);
                continue;
            }
            if (event?.discordSignupMessageId === messageId) {
                await prisma.bd_op_event
                    .update({
                        where: { id: opEventId },
                        data: { discordSignupMessageId: null },
                    })
                    .catch(() => undefined);
            }
            opEventPostedMessageStore.delete(opEventId);
        }
    }

    return null;
}

async function postCalendarOpToChannel(
    channel: TextChannel,
    signupStore: SignupStore,
    postContext: SignupPostContext,
    config: IConfig,
    event: OpEventSnapshot,
    logLabel: string,
    source: "command" | "schedule",
    requestedBy?: { id: string; tag: string },
): Promise<PostOpResult> {
    return runSignupPostQueue(event.id, () =>
        postCalendarOpToChannelLocked(
            channel,
            signupStore,
            postContext,
            config,
            event,
            logLabel,
            source,
            requestedBy,
        ),
    );
}

async function postCalendarOpToChannelLocked(
    channel: TextChannel,
    signupStore: SignupStore,
    postContext: SignupPostContext,
    config: IConfig,
    event: OpEventSnapshot,
    logLabel: string,
    source: "command" | "schedule",
    requestedBy?: { id: string; tag: string },
): Promise<PostOpResult> {
    const existingUrl = await findExistingPostForEvent(channel, event.id);
    if (existingUrl) {
        return { status: "already_posted", messageUrl: existingUrl };
    }

    let claimToken: string | null = null;
    const claim = await tryClaimSignupPost(event.id);
    if (claim.result === "already_posted") {
        const url = await findExistingPostForEvent(channel, event.id);
        return url
            ? { status: "already_posted", messageUrl: url }
            : { status: "already_posted", messageUrl: messageUrl(channel.guildId, channel.id, "unknown") };
    }
    if (claim.result === "in_progress") {
        const url = await waitForExistingSignupPost(channel, event.id);
        if (url) {
            return { status: "already_posted", messageUrl: url };
        }

        // Wait finished with no message — only reclaim if the claim is genuinely stale
        // (crash mid-post). A live Discord send can easily exceed a few seconds; stealing
        // that claim is what produced duplicate scheduled announcements.
        const reclaim = await reclaimStaleSignupPostClaim(event.id);
        if (!reclaim.reclaimed) {
            const after = await findExistingPostForEvent(channel, event.id);
            if (after) {
                return { status: "already_posted", messageUrl: after };
            }
            Logger.logEvent(logLabel, "Signup post still in flight; skipping to avoid duplicate", {
                opEventId: event.id,
                source,
            });
            return {
                status: "already_posted",
                messageUrl: messageUrl(channel.guildId, channel.id, "pending"),
            };
        }
        claimToken = reclaim.claimToken;
        Logger.logEvent(logLabel, "Reclaimed stale signup post claim", { opEventId: event.id, source });
    } else {
        claimToken = claim.claimToken;
    }

    try {
        const message = await sendOpSignupMessage(
            channel,
            signupStore,
            postContext,
            config,
            event,
            claimToken,
        );

        Logger.logEvent(logLabel, `Signup posted (${source})`, {
            source,
            requestedById: requestedBy?.id,
            requestedByTag: requestedBy?.tag,
            messageId: message.id,
            channelId: channel.id,
            opEventId: event.id,
            closesAt: new Date(mainOpSignupExpiryStore.get(message.id) ?? Date.now()).toISOString(),
        });

        return { status: "posted", message };
    } catch (err) {
        await releaseSignupPostClaim(event.id, claimToken);
        throw err;
    }
}

export async function postMainOpToChannel(
    channel: TextChannel,
    signupStore: SignupStore,
    config: IConfig,
    source: "command" | "schedule" = "schedule",
    requestedBy?: { id: string; tag: string },
    eventOverride?: OpEventSnapshot | null,
): Promise<PostOpResult> {
    const event = eventOverride === undefined ? await getUpcomingMainOpEvent() : eventOverride;
    if (!event) {
        return { status: "no_event" };
    }

    const postContext = postContextFromMainEvent(event);
    return postCalendarOpToChannel(
        channel,
        signupStore,
        postContext,
        config,
        event,
        "MainOp",
        source,
        requestedBy,
    );
}

export async function postFunOpToChannel(
    channel: TextChannel,
    signupStore: SignupStore,
    config: IConfig,
): Promise<PostOpResult> {
    const event = await getUpcomingFunOpEvent();
    if (!event) {
        return { status: "no_event" };
    }

    const postContext = postContextFromFunEvent(event);
    return postCalendarOpToChannel(
        channel,
        signupStore,
        postContext,
        config,
        event,
        "FunOp",
        "command",
    );
}

export async function postGameNightToChannel(
    channel: TextChannel,
    signupStore: SignupStore,
    config: IConfig,
    title: string,
    description: string,
    eventTime: Date,
): Promise<Message> {
    const postContext: SignupPostContext = {
        kind: "gamenight",
        title: `Game Night | ${title}`,
        description,
        timeFieldValue: `${buildDiscordTimestamp(eventTime)}\n🕒 ${buildDiscordRelativeTimestamp(eventTime)}`,
        color: 0x9b59b6,
        eventStartUtc: eventTime,
        loaEnabled: false,
        flatAttendance: true,
    };

    const message = await sendOpSignupMessage(channel, signupStore, postContext, config, null);

    Logger.logEvent("GameNight", "Game night signup posted", {
        messageId: message.id,
        channelId: channel.id,
    });

    return message;
}

export async function handleMainOp(
    interaction: ChatInputCommandInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    try {
        const regionChoice = interaction.options.getString("region");
        const region = regionChoice === "EU" || regionChoice === "NA" ? regionChoice : null;
        const event = await selectMainOpForManualPost(region);
        if (!event) {
            await interaction.editReply(
                region
                    ? `No upcoming main or campaign operation found for ${region}.`
                    : "No upcoming main or campaign operation found in the calendar.",
            );
            return;
        }

        const channelId = resolveAnnouncementsChannelId(config, resolveOpRegion(event));
        if (!channelId) {
            await interaction.editReply("Announcements channel is not configured.");
            return;
        }

        const channel = await guild.channels.fetch(channelId);
        if (!(channel instanceof TextChannel)) {
            await interaction.editReply("The configured announcements channel is not a text channel.");
            return;
        }

        const result = await postMainOpToChannel(channel, signupStore, config, "command", {
            id: interaction.user.id,
            tag: interaction.user.tag,
        }, event);

        if (result.status === "no_event") {
            await interaction.editReply("No upcoming main or campaign operation found in the calendar.");
            return;
        }
        if (result.status === "already_posted") {
            await interaction.editReply(`A signup post already exists for this operation: ${result.messageUrl}`);
            return;
        }
        if (result.status === "no_channel") {
            await interaction.editReply("Could not resolve announcements channel.");
            return;
        }

        const regionLabel = resolveOpRegion(event);
        const where = regionLabel ? `${regionLabel} ` : "";
        await interaction.editReply(`${where}main op signup post created in <#${channel.id}>.`);
    } catch (err) {
        Logger.logError("MainOp", err);
        await interaction.editReply("Failed to create main op signup message.");
    }
}

export async function handleFunOp(
    interaction: ChatInputCommandInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    try {
        const event = await getUpcomingFunOpEvent();
        if (!event) {
            await interaction.editReply("No upcoming fun operation found in the calendar.");
            return;
        }

        const channelId = resolveAnnouncementsChannelId(config, resolveOpRegion(event));
        if (!channelId) {
            await interaction.editReply("Announcements channel is not configured.");
            return;
        }

        const channel = await guild.channels.fetch(channelId);
        if (!(channel instanceof TextChannel)) {
            await interaction.editReply("The configured announcements channel is not a text channel.");
            return;
        }

        const result = await postFunOpToChannel(channel, signupStore, config);

        if (result.status === "no_event") {
            await interaction.editReply("No upcoming fun operation found in the calendar.");
            return;
        }
        if (result.status === "already_posted") {
            await interaction.editReply(`A signup post already exists for this operation: ${result.messageUrl}`);
            return;
        }

        await interaction.editReply(`Fun op signup post created in <#${channel.id}>.`);
    } catch (err) {
        Logger.logError("FunOp", err);
        await interaction.editReply("Failed to create fun op signup message.");
    }
}

export async function handleGameNight(
    interaction: ChatInputCommandInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    try {
        const channelId = resolveAnnouncementsChannelId(config);
        if (!channelId) {
            await interaction.editReply("Announcements channel is not configured.");
            return;
        }

        const channel = await guild.channels.fetch(channelId);
        if (!(channel instanceof TextChannel)) {
            await interaction.editReply("The configured announcements channel is not a text channel.");
            return;
        }

        const titleInput = interaction.options.getString("title", true).trim();
        const descriptionInput = interaction.options.getString("description", true).trim();
        const timeInputEst = interaction.options.getString("time_est", true).trim();
        const parsedTime = parseFunOpTimeEst(timeInputEst);

        if (!parsedTime) {
            await interaction.editReply(
                "Could not parse `time_est`. Try `7:30 PM`, `Sat 7:30 PM`, or `Saturday 7:30 PM` (EST assumed).",
            );
            return;
        }

        const message = await postGameNightToChannel(
            channel,
            signupStore,
            config,
            titleInput,
            descriptionInput,
            parsedTime,
        );

        await interaction.editReply(`Game night signup post created in <#${channel.id}> (${message.url}).`);
    } catch (err) {
        Logger.logError("GameNight", err);
        await interaction.editReply("Failed to create game night signup message.");
    }
}

async function memberHasBdcRole(interaction: ButtonInteraction | ModalSubmitInteraction, bdcRoleId: string): Promise<boolean> {
    if (!bdcRoleId) return true;
    const member = interaction.member;
    if (!member || !("roles" in member)) return false;
    const roles = member.roles;
    if (Array.isArray(roles)) return roles.includes(bdcRoleId);
    return roles.cache.has(bdcRoleId);
}

async function ensureMatchingCompanyRole(
    guild: Guild,
    userId: string,
    config: IConfig,
    region: OpRegion | null,
    memberTimezone: string | null | undefined,
): Promise<string | null> {
    if (!region || memberTimezone !== region) return null;
    const addId = firstMappedRoleId(config.roleMappings.timezones, region);
    if (!addId) return null;
    const other: OpRegion = region === "EU" ? "NA" : "EU";
    const removeId = firstMappedRoleId(config.roleMappings.timezones, other);
    try {
        const member = await guild.members.fetch(userId);
        let changed = false;
        if (!member.roles.cache.has(addId)) {
            await member.roles.add(addId, `Signed up for ${region} operation`);
            changed = true;
        }
        if (removeId && removeId !== addId && member.roles.cache.has(removeId)) {
            await member.roles.remove(removeId, `Signed up for ${region} operation`);
            changed = true;
        }
        return changed ? COMPANY_LABEL_BY_REGION[region] : null;
    } catch (err) {
        Logger.logError("MainOpSignupCompanyRole", err);
        return null;
    }
}

export async function handleMainOpSignup(
    interaction: ButtonInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    if (interaction.customId !== MAINOP_SIGNUP_BUTTON_ID) return;
    if (!interaction.message?.id) return;

    const messageId = interaction.message.id;
    const guild = interaction.guild;

    if (!guild) {
        await interaction.reply({ content: "This interaction must be used inside a server.", flags: MessageFlags.Ephemeral });
        return;
    }

    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const cached = signupPostContextStore.get(messageId) ?? null;
        if (cached && !cached.opEventId) {
            const dbUser = await prisma.user.findUnique({
                where: { discordId: interaction.user.id },
                select: { bd_servicerecord: { select: { Timezone: true } } },
            });
            if (!dbUser?.bd_servicerecord) {
                await interaction.editReply({ content: "You must have an active service record to sign up." });
                return;
            }
            if (!areSignupsOpen(messageId, interaction.message, cached, null)) {
                await lockMainOpMessage(interaction.message, signupStore, guild, config, null);
                await interaction.editReply({ content: "Signups are closed for this post." });
                return;
            }
            const memoryEntries = signupStore.get(messageId) ?? [];
            if (memoryEntries.some((entry) => entry.userId === interaction.user.id)) {
                await interaction.editReply({
                    content: "You are already signed up for this operation.",
                    components: buildEphemeralUnAttendComponents(messageId),
                });
                return;
            }
            memoryEntries.push({ userId: interaction.user.id, signedAt: Date.now() });
            signupStore.set(messageId, memoryEntries);
            await refreshSignupAnnouncementMessage(interaction.message, messageId, signupStore, guild, config, {
                calendarEvent: null,
                rosterFromStore: true,
            });
            const companyNote = await ensureMatchingCompanyRole(
                guild,
                interaction.user.id,
                config,
                cached.region ?? null,
                dbUser.bd_servicerecord.Timezone,
            );
            await interaction.editReply({
                content: companyNote
                    ? `You are signed up. The roster has been updated, and your ${companyNote} role is set.`
                    : "You are signed up. The roster has been updated.",
                components: buildEphemeralUnAttendComponents(messageId),
            });
            return;
        }

        const outcome = await commitOpSignup({
            discordId: interaction.user.id,
            messageId,
            message: interaction.message,
            cached,
            now: new Date(),
        });

        if (outcome.status === "no_record") {
            await interaction.editReply({ content: "You must have an active service record to sign up." });
            return;
        }

        if (outcome.status === "unlinked") {
            if (!areSignupsOpen(messageId, interaction.message, undefined, null)) {
                await lockMainOpMessage(interaction.message, signupStore, guild, config, null);
                await interaction.editReply({ content: "Signups are closed for this post." });
                return;
            }
            const memoryEntries = signupStore.get(messageId) ?? [];
            if (memoryEntries.some((entry) => entry.userId === interaction.user.id)) {
                await interaction.editReply({
                    content: "You are already signed up for this operation.",
                    components: buildEphemeralUnAttendComponents(messageId),
                });
                return;
            }
            memoryEntries.push({ userId: interaction.user.id, signedAt: Date.now() });
            signupStore.set(messageId, memoryEntries);
            await refreshSignupAnnouncementMessage(interaction.message, messageId, signupStore, guild, config, {
                rosterFromStore: true,
            });
            await interaction.editReply({
                content: "You are signed up. The roster has been updated.",
                components: buildEphemeralUnAttendComponents(messageId),
            });
            return;
        }

        signupPostContextStore.set(messageId, outcome.postContext);

        if (outcome.status === "closed") {
            await lockMainOpMessage(interaction.message, signupStore, guild, config, outcome.event);
            await interaction.editReply({ content: "Signups are closed for this post." });
            return;
        }

        if (outcome.status === "already") {
            signupStore.set(messageId, outcome.entries);
            await interaction.editReply({
                content: "You are already signed up for this operation.",
                components: buildEphemeralUnAttendComponents(messageId),
            });
            return;
        }

        if (outcome.loaRemoved) {
            await syncLoaBoardForOp(outcome.event.id, guild, config, { calendarEvent: outcome.event });
        }
        await refreshSignupAnnouncementMessage(interaction.message, messageId, signupStore, guild, config, {
            calendarEvent: outcome.event,
        });

        const companyNote = await ensureMatchingCompanyRole(
            guild,
            interaction.user.id,
            config,
            outcome.postContext.region ?? resolveOpRegion(outcome.event),
            outcome.timezone,
        );

        await interaction.editReply({
            content: companyNote
                ? `You are signed up. The roster has been updated, and your ${companyNote} role is set.`
                : "You are signed up. The roster has been updated.",
            components: buildEphemeralUnAttendComponents(messageId),
        });
    } catch (err) {
        Logger.logError("MainOpSignup", err);
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply({
                content: "Something went wrong while adding your signup.",
            }).catch(() => undefined);
        } else {
            await interaction.reply({
                content: "Something went wrong while adding your signup.",
                flags: MessageFlags.Ephemeral,
            }).catch(() => undefined);
        }
    }
}

export async function handleMainOpLoaButton(
    interaction: ButtonInteraction,
    config: IConfig,
): Promise<void> {
    if (interaction.customId !== MAINOP_LOA_BUTTON_ID) return;
    if (!interaction.message?.id) return;

    const messageId = interaction.message.id;
    const postContext =
        signupPostContextStore.get(messageId) ?? (await ensurePostContextForMessage(messageId));
    if (!postContext?.loaEnabled || !postContext.opEventId) {
        await interaction.reply({ content: "LOA is not available for this post.", flags: MessageFlags.Ephemeral });
        return;
    }

    if (!(await memberHasBdcRole(interaction, config.permissions.bdcMemberRoleId))) {
        await interaction.reply({
            content: "You must be a Black Dagger Company member to submit LOA.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    const modal = new ModalBuilder()
        .setCustomId(`${MAINOP_LOA_MODAL_PREFIX}${messageId}`)
        .setTitle("Leave of Absence");

    const reasonInput = new TextInputBuilder()
        .setCustomId("loa_reason")
        .setLabel("Reason you cannot attend")
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(1000);

    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(reasonInput));
    await interaction.showModal(modal).catch((err) => {
        Logger.logError("MainOpLoaButton", err);
    });
}

export async function handleMainOpLoaModal(
    interaction: ModalSubmitInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    if (!interaction.customId.startsWith(MAINOP_LOA_MODAL_PREFIX)) return;

    const messageId = interaction.customId.slice(MAINOP_LOA_MODAL_PREFIX.length);
    const guild = interaction.guild;
    if (!guild) {
        await interaction.reply({ content: "This must be used in a server.", flags: MessageFlags.Ephemeral });
        return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const postContext = await ensurePostContextForMessage(messageId);
    if (!postContext?.loaEnabled || !postContext.opEventId) {
        await interaction.editReply({ content: "LOA is not available for this post." });
        return;
    }

    if (!(await memberHasBdcRole(interaction, config.permissions.bdcMemberRoleId))) {
        await interaction.editReply({
            content: "You must be a Black Dagger Company member to submit LOA.",
        });
        return;
    }

    const reason = interaction.fields.getTextInputValue("loa_reason").trim();
    if (!reason) {
        await interaction.editReply({ content: "Please provide a reason." });
        return;
    }

    try {
        const displayName = await resolveMemberDisplayName(guild, interaction.user.id);
        const loaChannelId = config.channels.loa.trim();
        if (!loaChannelId) {
            await interaction.editReply({ content: "LOA channel is not configured." });
            return;
        }

        const loaChannel = await guild.channels.fetch(loaChannelId);
        if (!(loaChannel instanceof TextChannel)) {
            await interaction.editReply({ content: "LOA channel is not a text channel." });
            return;
        }

        const opEventId = postContext.opEventId;
        if (!opEventId) {
            await interaction.editReply({ content: "LOA is not available for this post." });
            return;
        }

        const submitted = await prisma.$transaction(async (tx) => {
            const dbUser = await tx.user.findUnique({
                where: { discordId: interaction.user.id },
                select: { id: true },
            });
            if (!dbUser) return { status: "unlinked" as const };

            const event = await tx.bd_op_event.findUnique({
                where: { id: opEventId },
                select: opEventSelect,
            });
            if (!event) return { status: "missing" as const };

            await tx.bd_op_loa.create({
                data: {
                    opEventId,
                    userId: dbUser.id,
                    playerName: displayName,
                    reason,
                },
            });
            await tx.bd_op_signup.deleteMany({
                where: { opEventId, userId: dbUser.id },
            });
            return { status: "ok" as const, event };
        });

        if (submitted.status === "unlinked") {
            await interaction.editReply({ content: "Your Discord account is not linked in the database." });
            return;
        }
        if (submitted.status === "missing") {
            await interaction.editReply({ content: "This operation could not be found." });
            return;
        }

        removeSignupFromMemory(signupStore, messageId, interaction.user.id);
        await syncLoaBoardForOp(opEventId, guild, config, { calendarEvent: submitted.event });

        const signupMessage = await interaction.channel?.messages.fetch(messageId).catch(() => null);
        if (signupMessage) {
            await refreshSignupAnnouncementMessage(signupMessage, messageId, signupStore, guild, config, {
                calendarEvent: submitted.event,
            });
        }

        await interaction.editReply({
            content: "Your LOA has been recorded and you were removed from the signup roster.",
            components: buildEphemeralUnLoaComponents(messageId),
        });
    } catch (err) {
        if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "P2002") {
            await interaction.editReply({
                content: "You have already submitted LOA for this operation.",
                components: buildEphemeralUnLoaComponents(messageId),
            }).catch(() => undefined);
            return;
        }
        Logger.logError("MainOpLoa", err);
        await interaction.editReply({
            content: "Something went wrong while submitting LOA.",
        }).catch(() => undefined);
    }
}

export async function handleMainOpUnAttendButton(
    interaction: ButtonInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    if (!interaction.customId.startsWith(MAINOP_UNATTEND_BUTTON_PREFIX)) return;

    const announcementMessageId = interaction.customId.slice(MAINOP_UNATTEND_BUTTON_PREFIX.length);
    if (!announcementMessageId) return;

    const guild = interaction.guild;
    if (!guild) {
        await interaction.reply({ content: "This must be used in a server.", flags: MessageFlags.Ephemeral });
        return;
    }

    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const postContext =
            signupPostContextStore.get(announcementMessageId) ??
            (await ensurePostContextForMessage(announcementMessageId));
        if (!postContext) {
            await interaction.editReply({ content: "This signup post could not be found." });
            return;
        }

        const removed = await clearUserSignup(
            signupStore,
            announcementMessageId,
            interaction.user.id,
            postContext.opEventId,
        );
        if (removed.status === "no_record") {
            await interaction.editReply({
                content: "You must have an active service record to manage signups.",
            });
            return;
        }
        if (removed.status === "absent") {
            await interaction.editReply({
                content: "You are not signed up for this operation.",
            });
            return;
        }

        const announcementMessage = await interaction.channel?.messages.fetch(announcementMessageId).catch(() => null);
        if (announcementMessage) {
            await refreshSignupAnnouncementMessage(
                announcementMessage,
                announcementMessageId,
                signupStore,
                guild,
                config,
            );
        }

        await interaction.editReply({
            content: "You have been removed from the signup roster.",
        });
    } catch (err) {
        Logger.logError("MainOpUnAttend", err);
        await replyButtonEphemeral(interaction, "Something went wrong while removing your signup.");
    }
}

export async function handleMainOpUnLoaButton(
    interaction: ButtonInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    if (!interaction.customId.startsWith(MAINOP_UNLOA_BUTTON_PREFIX)) return;

    const announcementMessageId = interaction.customId.slice(MAINOP_UNLOA_BUTTON_PREFIX.length);
    if (!announcementMessageId) return;

    const guild = interaction.guild;
    if (!guild) {
        await interaction.reply({ content: "This must be used in a server.", flags: MessageFlags.Ephemeral });
        return;
    }

    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const postContext =
            signupPostContextStore.get(announcementMessageId) ??
            (await ensurePostContextForMessage(announcementMessageId));
        if (!postContext?.loaEnabled || !postContext.opEventId) {
            await interaction.editReply({ content: "LOA is not available for this post." });
            return;
        }

        if (!(await memberHasBdcRole(interaction, config.permissions.bdcMemberRoleId))) {
            await interaction.editReply({
                content: "You must be a Black Dagger Company member to manage LOA.",
            });
            return;
        }

        const removed = await retractUserOpLoa(postContext.opEventId, interaction.user.id);
        if (!removed) {
            await interaction.editReply({
                content: "You do not have an LOA on file for this operation.",
            });
            return;
        }

        await syncLoaBoardForOp(postContext.opEventId, guild, config, { calendarEvent: removed });

        const announcementMessage = await interaction.channel?.messages.fetch(announcementMessageId).catch(() => null);
        if (announcementMessage) {
            await refreshSignupAnnouncementMessage(
                announcementMessage,
                announcementMessageId,
                signupStore,
                guild,
                config,
                { calendarEvent: removed },
            );
        }

        await interaction.editReply({
            content: "Your LOA has been retracted.",
        });
    } catch (err) {
        Logger.logError("MainOpUnLoa", err);
        await replyButtonEphemeral(interaction, "Something went wrong while retracting your LOA.");
    }
}

/** Lock ended announcements, export roster to logs, clear in-memory cache — DB signups are kept. */
export async function finalizeEndedOpSignups(
    signupStore?: SignupStore,
    guild?: Guild,
    config?: IConfig,
): Promise<number> {
    const now = new Date();
    const endedOps = await prisma.bd_op_event.findMany({
        where: {
            endUtc: { lt: now },
            discordSignupMessageId: { not: null },
            signupRosterExportedAt: null,
        },
        select: opEventSelect,
    });

    if (endedOps.length === 0) return 0;

    let finalized = 0;
    for (const op of endedOps) {
        const messageId = op.discordSignupMessageId?.trim();
        if (!messageId) continue;

        if (signupStore) {
            signupStore.set(messageId, []);
        }

        if (!guild || !config) continue;

        const found = await findAnnouncementMessage(guild, config, messageId, resolveOpRegion(op));
        if (!found) continue;

        const calendarEvent: OpEventSnapshot = op;
        await lockMainOpMessage(found.message, signupStore ?? new Map(), guild, config, calendarEvent);
        finalized++;
    }

    if (finalized > 0) {
        Logger.logEvent("MainOp", "Finalized ended operation signups", { opCount: finalized });
    }

    return finalized;
}

/** Admin-only: delete persisted signup rows for ended operations. */
export async function deleteEndedOpSignupRecords(signupStore?: SignupStore): Promise<number> {
    const now = new Date();
    const { endedOps, total } = await prisma.$transaction(async (tx) => {
        const endedOps = await tx.bd_op_event.findMany({
            where: {
                endUtc: { lt: now },
                bd_op_signup: { some: {} },
            },
            select: { id: true, discordSignupMessageId: true },
        });
        if (endedOps.length === 0) return { endedOps, total: 0 };

        const deleted = await tx.bd_op_signup.deleteMany({
            where: { opEventId: { in: endedOps.map((op) => op.id) } },
        });
        return { endedOps, total: deleted.count };
    });

    if (endedOps.length === 0) return 0;

    for (const op of endedOps) {
        const messageId = op.discordSignupMessageId?.trim();
        if (signupStore && messageId) {
            signupStore.set(messageId, []);
        }
    }

    if (total > 0) {
        Logger.logEvent("MainOp", "Deleted signup records for ended operations", {
            opCount: endedOps.length,
            signupCount: total,
        });
    }

    return total;
}

/** Restore in-memory signup state and lock timers after a bot restart. */
export async function rehydrateSignupAnnouncementState(
    guild: Guild,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    const events = await prisma.bd_op_event.findMany({
        where: {
            cancelled: false,
            discordSignupMessageId: { not: null },
        },
        select: opEventSelect,
    });

    if (events.length === 0) return;

    const signupRows = await prisma.bd_op_signup.findMany({
        where: { opEventId: { in: events.map((event) => event.id) } },
        orderBy: { signedAt: "asc" },
        select: { opEventId: true, signedAt: true, User: { select: { discordId: true } } },
    });
    const entriesByEvent = new Map<string, SignupEntry[]>();
    for (const row of signupRows) {
        if (!row.User.discordId) continue;
        const bucket = entriesByEvent.get(row.opEventId) ?? [];
        bucket.push({ userId: row.User.discordId, signedAt: row.signedAt.getTime() });
        entriesByEvent.set(row.opEventId, bucket);
    }

    let rehydrated = 0;
    for (const event of events) {
        const messageId = event.discordSignupMessageId?.trim();
        if (!messageId || isPostingSentinel(messageId)) continue;

        const found = await findAnnouncementMessage(guild, config, messageId, resolveOpRegion(event));
        if (!found) continue;

        const calendarEvent: OpEventSnapshot = event;

        const postContext =
            event.opType === OpType.FUN_OPERATION
                ? postContextFromFunEvent(calendarEvent)
                : postContextFromMainEvent(calendarEvent);
        const expiresAt = event.endUtc.getTime();

        signupPostContextStore.set(messageId, { ...postContext, signupClosesAt: expiresAt });
        mainOpSignupExpiryStore.set(messageId, expiresAt);
        opEventPostedMessageStore.set(event.id, messageId);
        signupStore.set(messageId, entriesByEvent.get(event.id) ?? []);

        if (Date.now() >= expiresAt) {
            await lockMainOpMessage(found.message, signupStore, guild, config, calendarEvent, true);
        } else {
            scheduleMainOpLock(found.message, expiresAt, signupStore, guild, config, calendarEvent);
            await refreshSignupAnnouncementMessage(found.message, messageId, signupStore, guild, config, {
                calendarEvent,
                rosterFromStore: true,
            }).catch(() => undefined);
        }
        rehydrated++;
    }

    if (rehydrated > 0) {
        Logger.logEvent("MainOp", "Rehydrated signup announcement state after restart", { count: rehydrated });
    }
}

async function getActiveOrUpcomingMainOpEvent(): Promise<OpEventSnapshot | null> {
    const upcoming = await getUpcomingMainOpEvent();
    if (upcoming) return upcoming;

    const now = new Date();
    return prisma.bd_op_event.findFirst({
        where: {
            cancelled: false,
            opType: { in: [OpType.CAMPAIGN, OpType.SIDE_OPERATION] },
            startUtc: { lte: now },
            endUtc: { gte: now },
        },
        orderBy: { startUtc: "desc" },
        select: opEventSelect,
    });
}

export async function clearOpSignupsForEvent(
    opEventId: string,
    signupStore: SignupStore,
    guild: Guild,
    config: IConfig,
): Promise<{ deletedCount: number; messageRefreshed: boolean }> {
    const { deletedCount, event } = await prisma.$transaction(async (tx) => {
        const deleted = await tx.bd_op_signup.deleteMany({ where: { opEventId } });
        const event = await tx.bd_op_event.findUnique({
            where: { id: opEventId },
            select: opEventSelect,
        });
        return { deletedCount: deleted.count, event };
    });

    let messageRefreshed = false;
    const messageId = event?.discordSignupMessageId?.trim();
    if (messageId && event && !isPostingSentinel(messageId)) {
        const postContext =
            event.opType === OpType.FUN_OPERATION ? postContextFromFunEvent(event) : postContextFromMainEvent(event);
        signupPostContextStore.set(messageId, postContext);
        signupStore.set(messageId, []);

        const found = await findAnnouncementMessage(
            guild,
            config,
            messageId,
            resolveOpRegion(event),
        );
        if (found) {
            await refreshSignupAnnouncementMessage(found.message, messageId, signupStore, guild, config, {
                calendarEvent: event,
            });
            messageRefreshed = true;
        }
    }

    Logger.logEvent("MainOp", "Cleared op signups", {
        opEventId,
        deletedCount,
        messageRefreshed,
    });

    return { deletedCount, messageRefreshed };
}

export interface ResetSignupAnnouncementResult {
    signupsDeleted: number;
    loasDeleted: number;
    announcementReset: boolean;
    signupsReopened: boolean;
    loaBoardCleared: boolean;
}

export async function resetSignupAnnouncementForEvent(
    opEventId: string,
    signupStore: SignupStore,
    guild: Guild,
    config: IConfig,
): Promise<ResetSignupAnnouncementResult> {
    const cleared = await prisma.$transaction(async (tx) => {
        const event = await tx.bd_op_event.findUnique({
            where: { id: opEventId },
            select: {
                discordLoaBoardMessageId: true,
                ...opEventSelect,
            },
        });
        const signupsDeleted = await tx.bd_op_signup.deleteMany({ where: { opEventId } });
        const loasDeleted = await tx.bd_op_loa.deleteMany({ where: { opEventId } });
        if (event?.discordLoaBoardMessageId) {
            await tx.bd_op_event.update({
                where: { id: opEventId },
                data: { discordLoaBoardMessageId: null },
            });
        }
        return {
            event,
            signupsDeleted: signupsDeleted.count,
            loasDeleted: loasDeleted.count,
        };
    });

    const event = cleared.event;
    let loaBoardCleared = false;
    const loaBoardMessageId = event?.discordLoaBoardMessageId?.trim();
    const loaChannelId = config.channels.loa.trim();
    if (loaBoardMessageId && loaChannelId && !isPostingSentinel(loaBoardMessageId)) {
        const loaChannel = await guild.channels.fetch(loaChannelId).catch(() => null);
        if (loaChannel instanceof TextChannel) {
            await loaChannel.messages.delete(loaBoardMessageId).catch(() => undefined);
            loaBoardCleared = true;
        }
    }

    const messageId = event?.discordSignupMessageId?.trim();
    if (!messageId) {
        Logger.logEvent("MainOp", "Reset signup announcement (no linked message)", {
            opEventId,
            signupsDeleted: cleared.signupsDeleted,
            loasDeleted: cleared.loasDeleted,
        });
        return {
            signupsDeleted: cleared.signupsDeleted,
            loasDeleted: cleared.loasDeleted,
            announcementReset: false,
            signupsReopened: false,
            loaBoardCleared,
        };
    }

    signupStore.set(messageId, []);

    const existingTimeout = mainOpSignupTimeoutStore.get(messageId);
    if (existingTimeout) {
        clearTimeout(existingTimeout);
        mainOpSignupTimeoutStore.delete(messageId);
    }

    const expiresAt = event!.endUtc.getTime();
    mainOpSignupExpiryStore.set(messageId, expiresAt);

    const postContext =
        event!.opType === OpType.FUN_OPERATION ? postContextFromFunEvent(event!) : postContextFromMainEvent(event!);
    signupPostContextStore.set(messageId, { ...postContext, signupClosesAt: expiresAt });

    let announcementReset = false;
    let signupsReopened = false;

    const found = await findAnnouncementMessage(guild, config, messageId, resolveOpRegion(event!));
    if (found) {
        const calendarEvent: OpEventSnapshot = event!;
        scheduleMainOpLock(found.message, expiresAt, signupStore, guild, config, calendarEvent);
        await refreshSignupAnnouncementMessage(found.message, messageId, signupStore, guild, config, {
            calendarEvent,
        });
        announcementReset = true;
        signupsReopened = Date.now() < expiresAt;
    } else {
        await prisma.bd_op_event.update({
            where: { id: opEventId },
            data: { discordSignupMessageId: null },
        });
        opEventPostedMessageStore.delete(opEventId);
        mainOpSignupExpiryStore.delete(messageId);
        signupPostContextStore.delete(messageId);
    }

    Logger.logEvent("MainOp", "Reset signup announcement", {
        opEventId,
        messageId,
        signupsDeleted: cleared.signupsDeleted,
        loasDeleted: cleared.loasDeleted,
        announcementReset,
        signupsReopened,
        loaBoardCleared,
    });

    return {
        signupsDeleted: cleared.signupsDeleted,
        loasDeleted: cleared.loasDeleted,
        announcementReset,
        signupsReopened,
        loaBoardCleared,
    };
}

export async function handleResetAnnouncement(
    interaction: ChatInputCommandInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    try {
        const event = await getActiveOrUpcomingMainOpEvent();
        if (!event) {
            await interaction.editReply("No active or upcoming main/campaign operation found.");
            return;
        }

        const result = await resetSignupAnnouncementForEvent(event.id, signupStore, guild, config);

        if (!result.announcementReset) {
            await interaction.editReply(
                `Cleared **${result.signupsDeleted}** signup(s) and **${result.loasDeleted}** LOA(s) for **${event.title}**, but no announcement message was found. Run \`/mainop\` to post a fresh signup embed.`,
            );
            return;
        }

        const parts = [
            `Reset **${event.title}** announcement.`,
            `Removed **${result.signupsDeleted}** signup(s) and **${result.loasDeleted}** LOA(s).`,
        ];
        if (result.signupsReopened) {
            parts.push("Signups are open again until the operation ends.");
        } else if (result.announcementReset) {
            parts.push("Signups remain closed — this operation has already ended.");
        }
        if (result.loaBoardCleared) {
            parts.push("LOA board cleared.");
        }

        await interaction.editReply(parts.join(" "));
    } catch (err) {
        Logger.logError("ResetAnnouncement", err);
        await interaction.editReply("Failed to reset the signup announcement.");
    }
}

export async function handleClearSignups(
    interaction: ChatInputCommandInteraction,
    signupStore: SignupStore,
    config: IConfig,
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    const scope = interaction.options.getString("scope") ?? "current";

    try {
        if (scope === "ended") {
            const deleted = await deleteEndedOpSignupRecords(signupStore);
            await interaction.editReply(
                deleted > 0
                    ? `Deleted **${deleted}** persisted signup record(s) from ended operations.`
                    : "No signup records found on ended operations.",
            );
            return;
        }

        const event = await getActiveOrUpcomingMainOpEvent();
        if (!event) {
            await interaction.editReply("No active or upcoming main/campaign operation found.");
            return;
        }

        const { deletedCount, messageRefreshed } = await clearOpSignupsForEvent(
            event.id,
            signupStore,
            guild,
            config,
        );

        const refreshNote = messageRefreshed ? " Announcement embed updated." : "";
        await interaction.editReply(
            `Cleared **${deletedCount}** signup(s) for **${event.title}**.${refreshNote}`,
        );
    } catch (err) {
        Logger.logError("ClearSignups", err);
        await interaction.editReply("Failed to clear signups.");
    }
}

export async function handleCheckNextMainPost(
    interaction: ChatInputCommandInteraction,
    config: IConfig,
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
        const next = await getNextScheduledMainOpPost(new Date(), config);
        const event = next?.event ?? (await getUpcomingMainOpEvent());
        if (!event) {
            await interaction.editReply("No upcoming main or campaign operation found in the calendar.");
            return;
        }

        const leadHours = config.operations.scheduledMainOpPostLeadHours;
        const postTarget = getMainOpScheduledPostTarget(event, config);
        const region = resolveOpRegion(event);
        const regionLabel = region ? ` (${region} — ${COMPANY_LABEL_BY_REGION[region]})` : "";
        const timeZone = scheduleTimeZoneForEvent(event);
        const clock = scheduleClockLabel(timeZone);

        if (!next) {
            await interaction.editReply(
                [
                    `The scheduled post window for **${event.title}**${regionLabel} has already passed.`,
                    `• Post date (${clock}): **${formatZonedDateTime(postTarget, timeZone)}**`,
                    `• Op starts (${clock}): **${formatZonedDateTime(event.startUtc, timeZone)}**`,
                    `Autopost only runs on that calendar date. Use \`/mainop\` to post manually if needed.`,
                ].join("\n"),
            );
            return;
        }

        const nextPostTime = next.at;
        const ts = Math.floor(nextPostTime.getTime() / 1000);
        const opLabel = ` for **${event.title}**${regionLabel}`;

        const lines = [
            `Next scheduled main op signup post${opLabel}:`,
            `• Your time: <t:${ts}:F> (${buildDiscordRelativeTimestamp(nextPostTime)})`,
            `• ${clock}: **${formatZonedDateTime(nextPostTime, timeZone)}**`,
            `Posts at **00:00 ${clock}** on **${formatZonedDateTime(postTarget, timeZone)}** (or the prior ${clock} day if the op starts within **${leadHours}** hours of that midnight). NA uses US Eastern. EU uses UK time. Only that calendar date.`,
        ];

        if (event) {
            const opTs = Math.floor(event.startUtc.getTime() / 1000);
            lines.push(
                "",
                `Op starts:`,
                `• Your time: <t:${opTs}:F> (${buildDiscordRelativeTimestamp(event.startUtc)})`,
                `• ${clock}: **${formatZonedDateTime(event.startUtc, timeZone)}**`,
            );
        }

        await interaction.editReply(lines.join("\n"));
    } catch (err) {
        Logger.logError("CheckNextMainPost", err);
        await interaction.editReply("Failed to calculate the next main op post time.");
    }
}
