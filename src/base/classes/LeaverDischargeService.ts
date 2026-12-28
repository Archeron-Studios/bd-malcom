import { Prisma } from "@prisma/client";
import { PermissionFlagsBits, type Guild, type GuildMember, type Role } from "discord.js";
import type { INicknameSyncSettings, IRoleMappings } from "../interfaces/iConfig.js";
import {
    buildRanklessNickname,
    nicknamesAreEqual,
    stripRankPrefixFromNickname,
} from "../lib/nicknameFormat.js";
import prisma from "./Database.js";
import { Logger } from "./Logger.js";
import { RoleSyncService } from "./RoleSyncService.js";

export type LeaverDepartureType = "graceful" | "recruit_release" | "removal";

export type LeaverRoleCategory =
    | "admin"
    | "moderator"
    | "member"
    | "company"
    | "billet"
    | "staff"
    | "rank"
    | "mos"
    | "cert"
    | "assignment"
    | "outcome";

export interface LeaverRoleChange {
    id: string;
    name: string;
    category: LeaverRoleCategory;
}

export interface LeaverRoleFailure extends LeaverRoleChange {
    error: string;
}

export type LeaverNicknameSkipReason =
    | "guild_owner"
    | "not_manageable"
    | "missing_player_name"
    | "missing_permission"
    | "failed";

export interface LeaverDischargeResult {
    discordId: string;
    tag: string;
    departureType: LeaverDepartureType;
    rolesRemoved: LeaverRoleChange[];
    rolesFailed: LeaverRoleFailure[];
    roleGranted: LeaverRoleChange | null;
    roleGrantFailed: LeaverRoleFailure | null;
    nicknamePrevious: string | null;
    nicknameNew: string | null;
    nicknameChanged: boolean;
    nicknameSkipReason: LeaverNicknameSkipReason | null;
}

export interface LeaverRestoreResult {
    discordId: string;
    tag: string;
    outcomeRolesRemoved: LeaverRoleChange[];
    outcomeRolesFailed: LeaverRoleFailure[];
    rolesAdded: string[];
    rolesRemoved: string[];
    nicknamePrevious: string | null;
    nicknameNew: string | null;
    nicknameChanged: boolean;
    nicknameSkipReason: string | null;
    syncSkippedReason: "no_service_record" | "not_in_guild" | null;
}

const DISCHARGE_REASON = "BD leaver discharge";
const PLACEHOLDER_ROLE_ID = "DISCORD_ROLE_ID_HERE";
const DIVIDER_MARK = /⎯/;
const HEADER_REMOVE_NAMES = new Map<string, LeaverRoleCategory>([
    ["admin", "admin"],
    ["moderator", "moderator"],
    ["black dagger", "member"],
    ["alpha company", "company"],
    ["bravo company", "company"],
]);
const OUTCOME_ROLE_NAMES: Record<LeaverDepartureType, string> = {
    removal: "Discharged",
    graceful: "Retired",
    recruit_release: "Guest",
};
const OUTCOME_ROLE_NAME_SET = new Set(
    Object.values(OUTCOME_ROLE_NAMES).map((name) => name.toLowerCase()),
);

type DischargeSection = "header" | "billet" | "rank" | "staff" | "assignment" | "keep";

/** Role ids the member actually holds. `roles.cache` drops any id whose Role object is not cached. */
function heldRoleIds(member: GuildMember): Set<string> {
    const ids = new Set<string>();
    const raw = (member as unknown as { _roles?: readonly string[] })._roles;
    if (raw) {
        for (const id of raw) ids.add(id);
    }
    for (const id of member.roles.cache.keys()) ids.add(id);
    ids.delete(member.guild.id);
    return ids;
}

function getErrorStatus(err: unknown): number | undefined {
    if (!err || typeof err !== "object") return undefined;
    const status = (err as { status?: unknown }).status;
    return typeof status === "number" ? status : undefined;
}

function getRetryAfterMs(err: unknown): number {
    if (!err || typeof err !== "object") return 1500;
    const raw = (err as { data?: { retry_after?: unknown } }).data?.retry_after;
    if (typeof raw === "number" && Number.isFinite(raw)) {
        return Math.min(8000, Math.max(250, Math.ceil(raw * 1000) + 100));
    }
    return 1500;
}

function errorMessage(err: unknown): string {
    if (err instanceof Error && err.message) return err.message;
    return String(err);
}

function normalizeRoleName(name: string): string {
    return name
        .replace(/[\u200B-\u200D\uFEFF]/g, "")
        .replace(/⎯+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
}

function isDividerRole(role: Role, defaultRoleIds: Set<string>): boolean {
    return defaultRoleIds.has(role.id) || DIVIDER_MARK.test(role.name);
}

function sectionForDivider(role: Role): DischargeSection {
    const label = normalizeRoleName(role.name);
    if (label.includes("billet")) return "billet";
    if (label.includes("rank")) return "rank";
    if (label.includes("staff shop")) return "staff";
    if (label.includes("staff assignment")) return "assignment";
    return "keep";
}

function addMappedRoles(
    target: Map<string, LeaverRoleCategory>,
    map: Record<string, string | string[]> | undefined,
    category: LeaverRoleCategory,
    skipIds?: Set<string>,
): void {
    if (!map) return;
    for (const value of Object.values(map)) {
        const roleIds = Array.isArray(value) ? value : [value];
        for (const roleId of roleIds) {
            if (!roleId || roleId === PLACEHOLDER_ROLE_ID || target.has(roleId) || skipIds?.has(roleId)) continue;
            target.set(roleId, category);
        }
    }
}

function outcomeRoleIds(guild: Guild): Set<string> {
    const ids = new Set<string>();
    for (const role of guild.roles.cache.values()) {
        if (OUTCOME_ROLE_NAME_SET.has(normalizeRoleName(role.name))) ids.add(role.id);
    }
    return ids;
}

function findOutcomeRole(guild: Guild, departureType: LeaverDepartureType): Role | undefined {
    const wanted = OUTCOME_ROLE_NAMES[departureType].toLowerCase();
    return guild.roles.cache.find((role) => normalizeRoleName(role.name) === wanted);
}

export function parseDepartureType(value: unknown): LeaverDepartureType | null {
    if (value === "graceful" || value === "recruit_release" || value === "removal") return value;
    return null;
}

export function departureTypeFromRetired(reason: string | null | undefined, graceful: boolean | null | undefined): LeaverDepartureType {
    const text = reason?.trim() ?? "";
    if (text.startsWith("[Recruit Release]") || text.startsWith("[Recruit release]")) return "recruit_release";
    if (text.startsWith("[Dishonorable Discharge]") || text.startsWith("[Removal]")) return "removal";
    if (text.startsWith("[Honorable Discharge]")) return "graceful";
    return graceful === false ? "removal" : "graceful";
}

/** Roles discharge strips: header membership roles, billets, ranks, certs, shops, and staff assignments. */
export function dischargeRoleIds(guild: Guild, mappings: IRoleMappings): Map<string, LeaverRoleCategory> {
    const ids = new Map<string, LeaverRoleCategory>();
    const defaultRoleIds = new Set((mappings.defaultRoles ?? []).filter((id) => id && id !== PLACEHOLDER_ROLE_ID));
    const keepOutcomeIds = outcomeRoleIds(guild);
    const skipMapped = new Set([...defaultRoleIds, ...keepOutcomeIds]);

    addMappedRoles(ids, mappings.assignments, "billet", skipMapped);
    addMappedRoles(ids, mappings.ranks, "rank", skipMapped);
    addMappedRoles(ids, mappings.mos, "mos", skipMapped);
    addMappedRoles(ids, mappings.trainedMOS, "cert", skipMapped);
    addMappedRoles(ids, mappings.sshops, "staff", skipMapped);
    addMappedRoles(ids, mappings.timezones, "company", skipMapped);
    addMappedRoles(ids, mappings.websiteRoles, "member", skipMapped);

    const roles = [...guild.roles.cache.values()]
        .filter((role) => role.id !== guild.id)
        .sort((a, b) => b.position - a.position);

    let section: DischargeSection = "header";
    for (const role of roles) {
        if (isDividerRole(role, defaultRoleIds)) {
            section = sectionForDivider(role);
            ids.delete(role.id);
            continue;
        }
        if (section === "keep" || defaultRoleIds.has(role.id)) {
            ids.delete(role.id);
            continue;
        }
        if (keepOutcomeIds.has(role.id) || OUTCOME_ROLE_NAME_SET.has(normalizeRoleName(role.name))) {
            ids.set(role.id, "outcome");
            continue;
        }
        if (section === "header") {
            const category = HEADER_REMOVE_NAMES.get(normalizeRoleName(role.name));
            if (category) ids.set(role.id, category);
            continue;
        }
        if (section === "billet") ids.set(role.id, ids.get(role.id) ?? "billet");
        else if (section === "rank") ids.set(role.id, ids.get(role.id) ?? "rank");
        else if (section === "staff") ids.set(role.id, ids.get(role.id) ?? "staff");
        else if (section === "assignment") ids.set(role.id, "assignment");
    }

    for (const roleId of defaultRoleIds) ids.delete(roleId);
    return ids;
}

async function resolvePlayerName(discordId: string, explicitName: string | null | undefined): Promise<string | null> {
    const provided = explicitName?.trim();
    if (provided) return provided;

    const rows = await prisma.$queryRaw<Array<{ name: string | null }>>(Prisma.sql`
        SELECT name
        FROM (
            SELECT COALESCE(NULLIF(BTRIM(c."Playername"), ''), NULLIF(BTRIM(u.name), '')) AS name,
                   1 AS priority,
                   NULL::timestamp AS leaving
            FROM bd_servicerecord sr
            JOIN "User" u ON u.id = sr.id
            LEFT JOIN bd_core c ON c.id = u.id
            WHERE sr."DiscordID" = ${discordId}
            UNION ALL
            SELECT NULLIF(BTRIM(r."playerName"), ''),
                   2,
                   r."dateLeaving"
            FROM bd_retired r
            WHERE r."leaverDiscordId" = ${discordId}
            UNION ALL
            SELECT NULLIF(BTRIM(c."Playername"), ''),
                   3,
                   NULL::timestamp
            FROM bd_core c
            WHERE c."DiscordID" = ${discordId}
        ) candidates
        WHERE name IS NOT NULL AND name <> ''
        ORDER BY priority ASC, leaving DESC NULLS LAST
        LIMIT 1
    `);
    const name = rows[0]?.name?.trim() ?? "";
    return name || null;
}

async function resolveDepartureType(
    discordId: string,
    explicitType: LeaverDepartureType | null | undefined,
): Promise<LeaverDepartureType> {
    if (explicitType) return explicitType;

    const retired = await prisma.bd_retired.findFirst({
        where: { leaverDiscordId: discordId },
        orderBy: { dateLeaving: "desc" },
        select: { reason: true, graceful: true, departureType: true },
    });
    const stored = parseDepartureType(retired?.departureType);
    if (stored) return stored;
    return departureTypeFromRetired(retired?.reason, retired?.graceful);
}

async function withRateLimitRetry(run: () => Promise<unknown>): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await run();
            return;
        } catch (err) {
            if (attempt === 0 && getErrorStatus(err) === 429) {
                await new Promise((resolve) => setTimeout(resolve, getRetryAfterMs(err)));
                continue;
            }
            throw err;
        }
    }
}

async function setGuildMemberNickname(member: GuildMember, nickname: string): Promise<void> {
    await withRateLimitRetry(() => member.setNickname(nickname, DISCHARGE_REASON));
}

export class LeaverDischargeService {
    constructor(
        private readonly guild: Guild,
        private readonly mappings: IRoleMappings,
        private readonly nicknameSync: INicknameSyncSettings,
    ) {}

    async discharge(input: {
        discordId: string;
        playerName?: string | null;
        departureType?: LeaverDepartureType | null;
    }): Promise<LeaverDischargeResult> {
        await this.guild.roles.fetch();
        const member = await this.guild.members.fetch({ user: input.discordId, force: true });

        let departureType: LeaverDepartureType = input.departureType ?? "graceful";
        try {
            departureType = await resolveDepartureType(input.discordId, input.departureType);
        } catch (err) {
            Logger.logError("LeaverDischarge", err);
        }

        const managed = dischargeRoleIds(this.guild, this.mappings);
        const held = heldRoleIds(member);
        const keepOutcomeId = findOutcomeRole(this.guild, departureType)?.id;
        const toRemove: LeaverRoleChange[] = [];

        for (const [roleId, category] of managed) {
            if (!held.has(roleId) || roleId === keepOutcomeId) continue;
            const role = this.guild.roles.cache.get(roleId);
            toRemove.push({
                id: roleId,
                name: role?.name ?? roleId,
                category,
            });
        }

        const rolesRemoved: LeaverRoleChange[] = [];
        const rolesFailed: LeaverRoleFailure[] = [];
        const removable: LeaverRoleChange[] = [];

        for (const role of toRemove) {
            const guildRole = this.guild.roles.cache.get(role.id);
            if (guildRole && !guildRole.editable) {
                rolesFailed.push({ ...role, error: "Bot cannot manage this role (hierarchy or permissions)." });
                continue;
            }
            removable.push(role);
        }

        if (removable.length > 0) {
            try {
                await member.roles.remove(
                    removable.map((role) => role.id),
                    DISCHARGE_REASON,
                );
                rolesRemoved.push(...removable);
            } catch (batchErr) {
                if (getErrorStatus(batchErr) === 429) {
                    await new Promise((resolve) => setTimeout(resolve, getRetryAfterMs(batchErr)));
                }
                for (const role of removable) {
                    try {
                        await member.roles.remove(role.id, DISCHARGE_REASON);
                        rolesRemoved.push(role);
                    } catch (err) {
                        rolesFailed.push({ ...role, error: errorMessage(err) });
                    }
                }
            }
        }

        let roleGranted: LeaverRoleChange | null = null;
        let roleGrantFailed: LeaverRoleFailure | null = null;
        const outcomeRole = findOutcomeRole(this.guild, departureType);
        if (!outcomeRole) {
            roleGrantFailed = {
                id: "",
                name: OUTCOME_ROLE_NAMES[departureType],
                category: "outcome",
                error: `Discord role "${OUTCOME_ROLE_NAMES[departureType]}" was not found.`,
            };
        } else if (!outcomeRole.editable) {
            roleGrantFailed = {
                id: outcomeRole.id,
                name: outcomeRole.name,
                category: "outcome",
                error: "Bot cannot manage this role (hierarchy or permissions).",
            };
        } else if (!heldRoleIds(member).has(outcomeRole.id)) {
            try {
                await withRateLimitRetry(() => member.roles.add(outcomeRole.id, DISCHARGE_REASON));
                roleGranted = { id: outcomeRole.id, name: outcomeRole.name, category: "outcome" };
            } catch (err) {
                roleGrantFailed = {
                    id: outcomeRole.id,
                    name: outcomeRole.name,
                    category: "outcome",
                    error: errorMessage(err),
                };
            }
        } else {
            roleGranted = { id: outcomeRole.id, name: outcomeRole.name, category: "outcome" };
        }

        const nicknamePrevious = member.nickname ?? null;
        let nicknameNew: string | null = null;
        let nicknameChanged = false;
        let nicknameSkipReason: LeaverNicknameSkipReason | null = null;

        const me = this.guild.members.me;
        const canManageNicknames = me?.permissions.has(PermissionFlagsBits.ManageNicknames) ?? false;

        let playerName: string | null = null;
        try {
            playerName = await resolvePlayerName(input.discordId, input.playerName);
        } catch (err) {
            Logger.logError("LeaverDischarge", err);
        }

        nicknameNew =
            buildRanklessNickname(playerName) ??
            stripRankPrefixFromNickname(nicknamePrevious, this.nicknameSync.nicknameRankAbbrevOverrides);

        if (!nicknameNew) {
            nicknameSkipReason = "missing_player_name";
        } else if (nicknamesAreEqual(nicknamePrevious, nicknameNew)) {
            nicknameNew = nicknamePrevious ?? nicknameNew;
        } else if (!canManageNicknames) {
            nicknameSkipReason = "missing_permission";
            console.warn(`[LeaverDischarge] Bot lacks Manage Nicknames; skipped ${member.user.tag}`);
        } else if (member.id === this.guild.ownerId) {
            nicknameSkipReason = "guild_owner";
        } else if (!member.manageable) {
            nicknameSkipReason = "not_manageable";
        } else {
            try {
                await setGuildMemberNickname(member, nicknameNew);
                nicknameChanged = true;
            } catch (err) {
                nicknameSkipReason = "failed";
                console.error(`[LeaverDischarge] Failed to set nickname for ${member.user.tag}:`, err);
                Logger.logError("LeaverDischarge", err);
            }
        }

        const result: LeaverDischargeResult = {
            discordId: member.id,
            tag: member.user.tag,
            departureType,
            rolesRemoved,
            rolesFailed,
            roleGranted,
            roleGrantFailed,
            nicknamePrevious,
            nicknameNew,
            nicknameChanged,
            nicknameSkipReason,
        };

        Logger.logEvent("LeaverDischarge", `Discharged ${member.user.tag}`, {
            discordId: member.id,
            departureType,
            rolesRemoved: rolesRemoved.map((role) => `${role.category}:${role.name}`),
            rolesFailed: rolesFailed.map((role) => `${role.category}:${role.name}`),
            roleGranted: roleGranted?.name ?? "",
            roleGrantFailed: roleGrantFailed ? `${roleGrantFailed.name}: ${roleGrantFailed.error}` : "",
            nicknamePrevious: nicknamePrevious ?? "",
            nicknameNew: nicknameChanged ? nicknameNew ?? "" : "",
            nicknameSkipReason: nicknameSkipReason ?? "",
        });

        console.log(
            `[LeaverDischarge] ${member.user.tag} — removed ${rolesRemoved.length}, failed ${rolesFailed.length}, granted ${roleGranted?.name ?? roleGrantFailed?.name ?? "none"}, nickname ${nicknameChanged ? `→ ${nicknameNew}` : nicknameSkipReason ?? "unchanged"}`,
        );

        return result;
    }

    /**
     * Reverses a discharge: drops Retired/Guest/Discharged, then role-syncs the live service record.
     * Call this only after bd-web has restored bd_core and bd_servicerecord.
     */
    async restore(input: { discordId: string; playerName?: string | null }): Promise<LeaverRestoreResult> {
        await this.guild.roles.fetch();
        const member = await this.guild.members.fetch({ user: input.discordId, force: true });
        const held = heldRoleIds(member);
        const outcomeIds = outcomeRoleIds(this.guild);

        const outcomeRolesRemoved: LeaverRoleChange[] = [];
        const outcomeRolesFailed: LeaverRoleFailure[] = [];

        for (const roleId of outcomeIds) {
            if (!held.has(roleId)) continue;
            const role = this.guild.roles.cache.get(roleId);
            const change: LeaverRoleChange = {
                id: roleId,
                name: role?.name ?? roleId,
                category: "outcome",
            };
            if (role && !role.editable) {
                outcomeRolesFailed.push({
                    ...change,
                    error: "Bot cannot manage this role (hierarchy or permissions).",
                });
                continue;
            }
            try {
                await withRateLimitRetry(() => member.roles.remove(roleId, "BD leaver restore"));
                outcomeRolesRemoved.push(change);
            } catch (err) {
                outcomeRolesFailed.push({ ...change, error: errorMessage(err) });
            }
        }

        const roleSync = new RoleSyncService(this.guild, this.mappings, this.nicknameSync);
        const sync = await roleSync.syncMemberByDiscordId(member.id, "full");

        const result: LeaverRestoreResult = {
            discordId: member.id,
            tag: member.user.tag,
            outcomeRolesRemoved,
            outcomeRolesFailed,
            rolesAdded: sync.skipped ? [] : sync.result.rolesAdded,
            rolesRemoved: sync.skipped ? [] : sync.result.rolesRemoved,
            nicknamePrevious: sync.skipped ? (member.nickname ?? null) : sync.result.nicknamePrevious,
            nicknameNew: sync.skipped ? null : sync.result.nicknameNew,
            nicknameChanged: sync.skipped ? false : sync.result.nicknameChanged,
            nicknameSkipReason: sync.skipped
                ? sync.reason
                : sync.result.nicknameApplySkipReason ?? (sync.result.nicknameSyncFailed ? "failed" : null),
            syncSkippedReason: sync.skipped ? sync.reason : null,
        };

        Logger.logEvent("LeaverRestore", `Restored ${member.user.tag}`, {
            discordId: member.id,
            outcomeRolesRemoved: outcomeRolesRemoved.map((role) => role.name),
            outcomeRolesFailed: outcomeRolesFailed.map((role) => role.name),
            rolesAdded: result.rolesAdded,
            rolesRemoved: result.rolesRemoved,
            syncSkippedReason: result.syncSkippedReason ?? "",
        });

        return result;
    }
}
