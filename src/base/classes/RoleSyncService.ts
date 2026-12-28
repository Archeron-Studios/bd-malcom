import { PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import type { IRoleMappings, INicknameSyncSettings } from "../interfaces/iConfig.js";
import { DEFAULT_NICKNAME_SYNC_SETTINGS } from "../interfaces/iConfig.js";
import { companyScopedAssignmentKey } from "../lib/companyAssignment.js";
import { buildDesiredNickname, nicknamesAreEqual } from "../lib/nicknameFormat.js";
import prisma from "./Database.js";
import { Logger } from "./Logger.js";

/** What to apply during a member sync run. */
export type MemberSyncMode = "full" | "roles" | "nicknames";

export type NicknameAuditStatus =
    | "match"
    | "would_change"
    | "missing_player_name"
    | "owner_mismatch"
    | "not_manageable_mismatch";

export interface NicknameAuditMemberRow {
    discordUserId: string;
    tag: string;
    currentNickname: string | null;
    desiredNickname: string | null;
    status: NicknameAuditStatus;
}

export interface NicknameAuditResult {
    totalRecords: number;
    notInGuild: number;
    inGuild: number;
    match: number;
    wouldChange: number;
    missingPlayerName: number;
    ownerMismatch: number;
    notManageableMismatch: number;
    wouldChangeRows: NicknameAuditMemberRow[];
    ownerMismatchRows: NicknameAuditMemberRow[];
    notManageableRows: NicknameAuditMemberRow[];
    missingPlayerNameRows: NicknameAuditMemberRow[];
}

function getErrorStatus(err: unknown): number | undefined {
    if (!err || typeof err !== "object") return undefined;
    const s = (err as { status?: unknown }).status;
    return typeof s === "number" ? s : undefined;
}

function getRetryAfterMs(err: unknown): number {
    if (!err || typeof err !== "object") return 1500;
    const raw = (err as { data?: { retry_after?: unknown } }).data?.retry_after;
    if (typeof raw === "number" && Number.isFinite(raw)) {
        return Math.min(8000, Math.max(250, Math.ceil(raw * 1000) + 100));
    }
    return 1500;
}

async function setGuildMemberNickname(member: GuildMember, nickname: string, reason: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await member.setNickname(nickname, reason);
            return;
        } catch (err) {
            if (attempt === 0 && getErrorStatus(err) === 429) {
                await new Promise((r) => setTimeout(r, getRetryAfterMs(err)));
                continue;
            }
            throw err;
        }
    }
}

export type NicknameApplySkipReason = "guild_owner" | "not_manageable";

export interface MemberSyncResult {
    discordUserId: string;
    tag: string;
    rolesAdded: string[];
    rolesRemoved: string[];
    nicknameChanged: boolean;
    nicknameSyncFailed: boolean;
    /** Desired nickname differed but was not applied (owner or hierarchy). */
    nicknameApplySkipped: boolean;
    nicknameApplySkipReason: NicknameApplySkipReason | null;
    nicknamePrevious: string | null;
    nicknameNew: string | null;
}

/** Service record had a Discord ID but the user is not in the guild member cache. */
export interface SkippedMemberInfo {
    discordUserId: string;
    rank: string | null;
    siteName: string | null;
}

export interface SyncResult {
    synced: number;
    skipped: number;
    errors: number;
    nicknameErrors: number;
    memberResults: MemberSyncResult[];
    skippedMembers: SkippedMemberInfo[];
}

const SKIPPED_EMBED_CHUNK = 12;

/**
 * Discord's gateway member request can resolve after the first small chunk and leave the
 * rest of the server uncached. Listing over HTTP returns every member before the sync runs.
 */
async function cacheAllGuildMembers(guild: Guild): Promise<void> {
    let after: string | undefined;
    let pages = 0;
    let listed = 0;
    while (pages < 50) {
        const page = await guild.members.list(after ? { limit: 1000, after } : { limit: 1000 });
        pages++;
        listed += page.size;
        if (page.size < 1000) break;
        const last = page.last();
        if (!last || last.id === after) break;
        after = last.id;
    }
    console.log(
        `[RoleSync] Listed ${listed} members over HTTP; cache now ${guild.members.cache.size} (${pages} page(s)).`,
    );
}

function isUnknownGuildMember(err: unknown): boolean {
    if (!err || typeof err !== "object" || !("code" in err)) return false;
    const code = (err as { code: unknown }).code;
    return code === 10007 || code === 10013;
}

/**
 * Bulk member list can come back short. Fetch any service-record id that is still missing
 * so a partial cache is not reported as "not in guild".
 */
async function ensureServiceMembersCached(guild: Guild, discordIds: readonly string[]): Promise<void> {
    await guild.roles.fetch();
    await cacheAllGuildMembers(guild);

    const missing = [...new Set(discordIds.map((id) => id.trim()).filter((id) => id && !guild.members.cache.has(id)))];
    if (missing.length === 0) return;

    console.log(`[RoleSync] Fetching ${missing.length} members missing from the bulk list.`);
    const concurrency = 8;
    for (let i = 0; i < missing.length; i += concurrency) {
        const slice = missing.slice(i, i + concurrency);
        await Promise.all(
            slice.map(async (id) => {
                try {
                    await guild.members.fetch({ user: id, force: true });
                } catch (err) {
                    if (!isUnknownGuildMember(err)) {
                        console.error(`[RoleSync] Failed to fetch member ${id}:`, err);
                    }
                }
            }),
        );
    }
}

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

/** Lines like: `Corporal · John Doe (<@123>)` — chunk for Discord embed description limits. */
export function chunkSkippedMemberEmbedDescriptions(skipped: SkippedMemberInfo[]): string[] {
    if (skipped.length === 0) return [];
    const lines = skipped.map((s) => {
        const rank = s.rank?.trim() || "—";
        const name = s.siteName?.trim() || "—";
        return `${rank} · ${name} (<@${s.discordUserId}>)`;
    });
    const chunks: string[] = [];
    for (let i = 0; i < lines.length; i += SKIPPED_EMBED_CHUNK) {
        chunks.push(lines.slice(i, i + SKIPPED_EMBED_CHUNK).join("\n"));
    }
    return chunks;
}

export function memberHadSyncReportableChanges(m: MemberSyncResult): boolean {
    return (
        m.rolesAdded.length > 0 ||
        m.rolesRemoved.length > 0 ||
        m.nicknameChanged ||
        m.nicknameSyncFailed ||
        m.nicknameApplySkipped
    );
}

export function collectMappedRoleIds(mappings: IRoleMappings): string[] {
    const ids = new Set<string>();
    const allMaps = [
        mappings.assignments,
        mappings.ranks,
        mappings.mos,
        mappings.trainedMOS,
        mappings.sshops,
        mappings.timezones ?? {},
        mappings.websiteRoles ?? {},
    ];

    for (const roleId of mappings.defaultRoles ?? []) {
        if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") ids.add(roleId);
    }

    for (const map of allMaps) {
        for (const value of Object.values(map)) {
            const roleIds = Array.isArray(value) ? value : [value];
            for (const roleId of roleIds) {
                if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") ids.add(roleId);
            }
        }
    }
    return [...ids];
}

/** How many mapped role ids exist on this server. Role ids belong to one server, so this identifies it. */
export async function countMappedRolesOnGuild(guild: Guild, roleIds: readonly string[]): Promise<number> {
    await guild.roles.fetch();
    let found = 0;
    for (const id of roleIds) {
        if (guild.roles.cache.has(id)) found++;
    }
    return found;
}

export class RoleSyncService {
    private guild: Guild;
    private mappings: IRoleMappings;
    private nicknameSync: INicknameSyncSettings;

    private get managedRoleIds(): Set<string> {
        return new Set(collectMappedRoleIds(this.mappings));
    }

    constructor(guild: Guild, mappings: IRoleMappings, nicknameSync?: INicknameSyncSettings) {
        this.guild = guild;
        this.mappings = mappings;
        this.nicknameSync = nicknameSync ?? { ...DEFAULT_NICKNAME_SYNC_SETTINGS };
    }

    async syncAllRoles(mode: MemberSyncMode = "full"): Promise<SyncResult> {
        console.log(`[RoleSync] Fetching all guild members (mode=${mode})...`);

        if (mode !== "roles") {
            const me = this.guild.members.me;
            if (me && !me.permissions.has(PermissionFlagsBits.ManageNicknames)) {
                console.warn(
                    "[RoleSync] This bot lacks ManageNicknames on this server — nickname sync will fail until permissions are fixed.",
                );
            }
        }

        const serviceRecords = await prisma.bd_servicerecord.findMany({
            where: {
                DiscordID: {
                    not: "",
                },
            },
            select: {
                id: true,
                DiscordID: true,
                Assignment: true,
                Rank: true,
                MOS: true,
                trainedMOS: true,
                Timezone: true,
                User: {
                    select: {
                        role: true,
                        name: true,
                        bd_core: {
                            select: {
                                Playername: true,
                            },
                        },
                    },
                },
            },
        });

        console.log(`[RoleSync] Found ${serviceRecords.length} service records to process.`);
        await ensureServiceMembersCached(
            this.guild,
            serviceRecords.map((record) => record.DiscordID),
        );
        const managedRoles = this.managedRoleIds;
        const missingOnGuild = [...managedRoles].filter((id) => !this.guild.roles.cache.has(id)).length;
        Logger.logEvent("MemberSync", `Sync target [mode=${mode}]`, {
            guildId: this.guild.id,
            guildName: this.guild.name,
            memberCache: this.guild.members.cache.size,
            serviceRecords: serviceRecords.length,
            managedRoles: managedRoles.size,
            managedRolesMissingOnGuild: missingOnGuild,
        });
        let synced = 0;
        let skipped = 0;
        let errors = 0;
        let nicknameErrors = 0;
        const memberResults: MemberSyncResult[] = [];
        const skippedMembers: SkippedMemberInfo[] = [];

        const BATCH_SIZE = 25;
        for (let i = 0; i < serviceRecords.length; i += BATCH_SIZE) {
            const batch = serviceRecords.slice(i, i + BATCH_SIZE);

            const batchPromises = batch.map(async (record: (typeof serviceRecords)[number]) => {
                try {
                    const discordUserId = record.DiscordID.trim();

                    const member = this.guild.members.cache.get(discordUserId);
                    if (!member) {
                        const siteName = record.User?.name ?? null;
                        console.log(
                            `[RoleSync] Skipped (not in guild): Rank=${record.Rank ?? "—"} siteName=${siteName ?? "—"} discordId=${discordUserId}`,
                        );
                        return {
                            type: "skipped" as const,
                            info: {
                                discordUserId,
                                rank: record.Rank,
                                siteName,
                            } satisfies SkippedMemberInfo,
                        };
                    }

                    const result = await this.syncMemberRoles(member, record, mode);
                    return {
                        type: "synced" as const,
                        result,
                        hasChanges: memberHadSyncReportableChanges(result),
                        nicknameFailed: result.nicknameSyncFailed,
                    };
                } catch (err) {
                    console.error(`[RoleSync] Error processing record ${record.id}:`, err);
                    return { type: "error" as const };
                }
            });

            const batchResults = await Promise.all(batchPromises);

            for (const result of batchResults) {
                if (result.type === "synced") {
                    synced++;
                    if (result.nicknameFailed) {
                        nicknameErrors++;
                    }
                    if (result.hasChanges) {
                        memberResults.push(result.result);
                    }
                } else if (result.type === "skipped") {
                    skipped++;
                    skippedMembers.push(result.info);
                } else if (result.type === "error") {
                    errors++;
                }
            }
        }

        console.log(`[RoleSync] Processed ${serviceRecords.length} records in batches of ${BATCH_SIZE}`);

        const nickUpdated = memberResults.filter((m) => m.nicknameChanged).length;
        const nickSkippedBlocked = memberResults.filter((m) => m.nicknameApplySkipped).length;
        const roleRows = memberResults.filter((m) => m.rolesAdded.length > 0 || m.rolesRemoved.length > 0).length;
        Logger.logEvent("MemberSync", `Sync run complete [mode=${mode}]`, {
            synced,
            skipped,
            errors,
            nicknameErrors,
            nickUpdated,
            nickSkippedBlocked,
            roleRowsWithChanges: roleRows,
            detailRows: memberResults.length,
        });

        return { synced, skipped, errors, nicknameErrors, memberResults, skippedMembers };
    }

    /**
     * Re-applies mapped roles and nickname for one restored member.
     * Discharge outcome roles are not in the mapping set; the restore path removes those first.
     */
    async syncMemberByDiscordId(
        discordId: string,
        mode: MemberSyncMode = "full",
    ): Promise<
        | { skipped: true; reason: "no_service_record" | "not_in_guild" }
        | { skipped: false; result: MemberSyncResult }
    > {
        const record = await prisma.bd_servicerecord.findFirst({
            where: { DiscordID: discordId },
            select: {
                id: true,
                DiscordID: true,
                Assignment: true,
                Rank: true,
                MOS: true,
                trainedMOS: true,
                Timezone: true,
                User: {
                    select: {
                        role: true,
                        name: true,
                        bd_core: {
                            select: {
                                Playername: true,
                            },
                        },
                    },
                },
            },
        });

        if (!record) {
            return { skipped: true, reason: "no_service_record" };
        }

        await this.guild.roles.fetch();
        let member = this.guild.members.cache.get(discordId);
        if (!member) {
            try {
                member = await this.guild.members.fetch({ user: discordId, force: true });
            } catch (err) {
                if (isUnknownGuildMember(err)) {
                    return { skipped: true, reason: "not_in_guild" };
                }
                throw err;
            }
        }

        const result = await this.syncMemberRoles(member, record, mode);
        return { skipped: false, result };
    }

    /**
     * Compares each in-guild service record to the nickname template — no role or nickname writes.
     */
    async auditNicknames(): Promise<NicknameAuditResult> {
        console.log("[NameCheck] Fetching guild members...");

        const me = this.guild.members.me;
        if (me && !me.permissions.has(PermissionFlagsBits.ManageNicknames)) {
            console.warn(
                "[NameCheck] Bot lacks ManageNicknames — members listed as \"would change\" still need this permission to apply.",
            );
        }

        const serviceRecords = await prisma.bd_servicerecord.findMany({
            where: {
                DiscordID: {
                    not: "",
                },
            },
            select: {
                id: true,
                DiscordID: true,
                Rank: true,
                User: {
                    select: {
                        bd_core: {
                            select: {
                                Playername: true,
                            },
                        },
                    },
                },
            },
        });

        await ensureServiceMembersCached(
            this.guild,
            serviceRecords.map((record) => record.DiscordID),
        );

        const MISSING_NAME_SAMPLE_CAP = 25;
        let notInGuild = 0;
        let inGuild = 0;
        let match = 0;
        let wouldChange = 0;
        let missingPlayerName = 0;
        let ownerMismatch = 0;
        let notManageableMismatch = 0;
        const wouldChangeRows: NicknameAuditMemberRow[] = [];
        const ownerMismatchRows: NicknameAuditMemberRow[] = [];
        const notManageableRows: NicknameAuditMemberRow[] = [];
        const missingPlayerNameRows: NicknameAuditMemberRow[] = [];

        for (const record of serviceRecords) {
            const member = this.guild.members.cache.get(record.DiscordID.trim());
            if (!member) {
                notInGuild++;
                continue;
            }
            inGuild++;

            const playerName = record.User?.bd_core?.Playername ?? null;
            const desiredNick = buildDesiredNickname({
                rankLabel: record.Rank,
                playerName,
                template: this.nicknameSync.nicknameTemplate,
                rankAbbrevOverrides: this.nicknameSync.nicknameRankAbbrevOverrides,
            });
            const currentNickname = member.nickname ?? null;

            if (desiredNick === null) {
                missingPlayerName++;
                if (missingPlayerNameRows.length < MISSING_NAME_SAMPLE_CAP) {
                    missingPlayerNameRows.push({
                        discordUserId: member.id,
                        tag: member.user.tag,
                        currentNickname,
                        desiredNickname: null,
                        status: "missing_player_name",
                    });
                }
                continue;
            }

            if (nicknamesAreEqual(member.nickname, desiredNick)) {
                match++;
                continue;
            }

            const baseRow: NicknameAuditMemberRow = {
                discordUserId: member.id,
                tag: member.user.tag,
                currentNickname,
                desiredNickname: desiredNick,
                status: "would_change",
            };

            if (member.id === this.guild.ownerId) {
                ownerMismatch++;
                ownerMismatchRows.push({ ...baseRow, status: "owner_mismatch" });
                continue;
            }
            if (!member.manageable) {
                notManageableMismatch++;
                notManageableRows.push({ ...baseRow, status: "not_manageable_mismatch" });
                continue;
            }

            wouldChange++;
            wouldChangeRows.push(baseRow);
        }

        const anyIssue = wouldChange + missingPlayerName + ownerMismatch + notManageableMismatch > 0;
        Logger.logEvent("NameCheck", "Nickname audit complete", {
            totalRecords: serviceRecords.length,
            notInGuild,
            inGuild,
            match,
            wouldChange,
            missingPlayerName,
            ownerMismatch,
            notManageableMismatch,
            hasIssues: anyIssue,
        });

        return {
            totalRecords: serviceRecords.length,
            notInGuild,
            inGuild,
            match,
            wouldChange,
            missingPlayerName,
            ownerMismatch,
            notManageableMismatch,
            wouldChangeRows,
            ownerMismatchRows,
            notManageableRows,
            missingPlayerNameRows,
        };
    }

    private async syncMemberRoles(
        member: GuildMember,
        record: {
            Assignment: string | null;
            Rank: string | null;
            MOS: string | null;
            trainedMOS: string[];
            Timezone: "EU" | "NA";
            User: {
                role: string[];
                name: string | null;
                bd_core: { Playername: string | null } | null;
            };
        },
        mode: MemberSyncMode,
    ): Promise<MemberSyncResult> {
        let toAdd: string[] = [];
        let toRemove: string[] = [];

        if (mode !== "nicknames") {
            const desiredRoleIds = new Set<string>();
            const addFromMapping = (map: Record<string, string | string[]> | undefined, key: string | null | undefined) => {
                if (!key || !map) return;
                const value = map[key];
                if (!value) return;
                const roleIds = Array.isArray(value) ? value : [value];
                for (const roleId of roleIds) {
                    if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") {
                        desiredRoleIds.add(roleId);
                    }
                }
            };

            for (const roleId of this.mappings.defaultRoles ?? []) {
                if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") {
                    desiredRoleIds.add(roleId);
                }
            }

            const rawAssignment = record.Assignment?.trim() || null;
            const scopedAssignment = companyScopedAssignmentKey(rawAssignment, record.Timezone);
            if (scopedAssignment && this.mappings.assignments?.[scopedAssignment]) {
                addFromMapping(this.mappings.assignments, scopedAssignment);
            } else if (!rawAssignment || scopedAssignment === rawAssignment) {
                addFromMapping(this.mappings.assignments, rawAssignment);
            }
            addFromMapping(this.mappings.ranks, record.Rank);
            addFromMapping(this.mappings.mos, record.MOS);
            addFromMapping(this.mappings.timezones, record.Timezone);

            for (const trained of record.trainedMOS) {
                addFromMapping(this.mappings.trainedMOS, trained);
            }

            const userRoles = record.User?.role ?? [];
            for (const appRole of userRoles) {
                addFromMapping(this.mappings.sshops, appRole);
                addFromMapping(this.mappings.websiteRoles, appRole);
            }

            const managed = this.managedRoleIds;
            const currentRoleIds = heldRoleIds(member);

            toAdd = [...desiredRoleIds].filter((id) => !currentRoleIds.has(id) && this.guild.roles.cache.has(id));
            toRemove = [...managed].filter(
                (id) => currentRoleIds.has(id) && !desiredRoleIds.has(id) && this.guild.roles.cache.has(id),
            );

            if (toAdd.length > 0) {
                await member.roles.add(toAdd, "BD Malcom role sync");
                console.log(`[RoleSync] Added ${toAdd.length} role(s) to ${member.user.tag}`);
            }

            if (toRemove.length > 0) {
                await member.roles.remove(toRemove, "BD Malcom role sync");
                console.log(`[RoleSync] Removed ${toRemove.length} role(s) from ${member.user.tag}`);
            }
        }

        const resolveNames = (ids: string[]) => ids.map((id) => this.guild.roles.cache.get(id)?.name ?? id);

        let nicknameChanged = false;
        let nicknameSyncFailed = false;
        let nicknameApplySkipped = false;
        let nicknameApplySkipReason: NicknameApplySkipReason | null = null;
        const nicknamePrevious: string | null = member.nickname ?? null;
        let nicknameNew: string | null = null;

        const nicknameAuditReason = mode === "nicknames" ? "BD Malcom nickname sync" : "BD Malcom member sync";

        if (mode !== "roles") {
            const playerName = record.User?.bd_core?.Playername ?? null;
            const desiredNick = buildDesiredNickname({
                rankLabel: record.Rank,
                playerName,
                template: this.nicknameSync.nicknameTemplate,
                rankAbbrevOverrides: this.nicknameSync.nicknameRankAbbrevOverrides,
            });

            if (desiredNick !== null && !nicknamesAreEqual(member.nickname, desiredNick)) {
                if (member.id === this.guild.ownerId) {
                    nicknameNew = desiredNick;
                    nicknameApplySkipped = true;
                    nicknameApplySkipReason = "guild_owner";
                    console.log(`[RoleSync] Skipped nickname (guild owner): ${member.user.tag}`);
                    Logger.logEvent("MemberSync", `Nickname skipped (guild owner): ${member.user.tag}`, {
                        discordUserId: member.id,
                        before: nicknamePrevious ?? "",
                        target: desiredNick,
                    });
                } else if (!member.manageable) {
                    nicknameNew = desiredNick;
                    nicknameApplySkipped = true;
                    nicknameApplySkipReason = "not_manageable";
                    console.warn(
                        `[RoleSync] Skipped nickname (member not manageable — role hierarchy?): ${member.user.tag} (target: ${desiredNick})`,
                    );
                    Logger.logEvent("MemberSync", `Nickname skipped (not manageable): ${member.user.tag}`, {
                        discordUserId: member.id,
                        before: nicknamePrevious ?? "",
                        target: desiredNick,
                    });
                } else {
                    nicknameNew = desiredNick;
                    try {
                        await setGuildMemberNickname(member, desiredNick, nicknameAuditReason);
                        nicknameChanged = true;
                        console.log(`[RoleSync] Set nickname for ${member.user.tag} → ${desiredNick}`);
                        Logger.logEvent("MemberSync", `Nickname updated: ${member.user.tag}`, {
                            discordUserId: member.id,
                            before: nicknamePrevious ?? "",
                            after: desiredNick,
                        });
                    } catch (err) {
                        nicknameSyncFailed = true;
                        const status = getErrorStatus(err);
                        const code =
                            err && typeof err === "object" && "code" in err ? (err as { code: unknown }).code : undefined;
                        console.error(
                            `[RoleSync] Failed to set nickname for ${member.user.tag} (status=${status ?? "?"}, code=${String(code)}):`,
                            err,
                        );
                        Logger.logEvent("MemberSync", `Nickname FAILED: ${member.user.tag}`, {
                            discordUserId: member.id,
                            before: nicknamePrevious ?? "",
                            target: desiredNick,
                            status: status ?? null,
                            code: code !== undefined ? String(code) : null,
                        });
                        Logger.logError("MemberSync", err);
                    }
                }
            }
        }

        return {
            discordUserId: member.id,
            tag: member.user.tag,
            rolesAdded: resolveNames(toAdd),
            rolesRemoved: resolveNames(toRemove),
            nicknameChanged,
            nicknameSyncFailed,
            nicknameApplySkipped,
            nicknameApplySkipReason,
            nicknamePrevious,
            nicknameNew,
        };
    }
}
