import { PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import type { IRoleMappings, INicknameSyncSettings } from "../interfaces/iConfig.js";
import { DEFAULT_NICKNAME_SYNC_SETTINGS } from "../interfaces/iConfig.js";
import { buildDesiredNickname, nicknamesAreEqual } from "../lib/nicknameFormat.js";
import prisma from "./Database.js";
import { Logger } from "./Logger.js";

/** What to apply during a member sync run. */
export type MemberSyncMode = "full" | "roles" | "nicknames";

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

export interface MemberSyncResult {
    discordUserId: string;
    tag: string;
    rolesAdded: string[];
    rolesRemoved: string[];
    nicknameChanged: boolean;
    nicknameSyncFailed: boolean;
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
        m.nicknameSyncFailed
    );
}

export function formatMemberSyncReportBlock(m: MemberSyncResult): string {
    const parts: string[] = [];
    if (m.rolesAdded.length > 0) {
        parts.push(`+ ${m.rolesAdded.join(", ")}`);
    }
    if (m.rolesRemoved.length > 0) {
        parts.push(`- ${m.rolesRemoved.join(", ")}`);
    }
    if (m.nicknameChanged) {
        const prev =
            m.nicknamePrevious === null || m.nicknamePrevious === "" ? "(none)" : m.nicknamePrevious;
        parts.push(`nickname: \`${prev}\` → \`${m.nicknameNew ?? ""}\``);
    } else if (m.nicknameSyncFailed) {
        parts.push(`nickname: failed to set (target: \`${m.nicknameNew ?? "?"}\`)`);
    }
    return `<@${m.discordUserId}> has been updated:\n${parts.join("\n")}`;
}

export class RoleSyncService {
    private guild: Guild;
    private mappings: IRoleMappings;
    private nicknameSync: INicknameSyncSettings;

    private get managedRoleIds(): Set<string> {
        const ids = new Set<string>();
        const allMaps = [
            this.mappings.assignments,
            this.mappings.ranks,
            this.mappings.mos,
            this.mappings.trainedMOS,
            this.mappings.sshops,
        ];

        for (const roleId of this.mappings.defaultRoles ?? []) {
            if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") {
                ids.add(roleId);
            }
        }

        for (const map of allMaps) {
            for (const value of Object.values(map)) {
                const roleIds = Array.isArray(value) ? value : [value];
                for (const roleId of roleIds) {
                    if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") {
                        ids.add(roleId);
                    }
                }
            }
        }
        return ids;
    }

    constructor(guild: Guild, mappings: IRoleMappings, nicknameSync?: INicknameSyncSettings) {
        this.guild = guild;
        this.mappings = mappings;
        this.nicknameSync = nicknameSync ?? { ...DEFAULT_NICKNAME_SYNC_SETTINGS };
    }

    async syncAllRoles(mode: MemberSyncMode = "full"): Promise<SyncResult> {
        console.log(`[RoleSync] Fetching all guild members (mode=${mode})...`);
        await this.guild.members.fetch();
        console.log(`[RoleSync] Guild members cached.`);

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
                    const discordUserId = record.DiscordID;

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
        const roleRows = memberResults.filter((m) => m.rolesAdded.length > 0 || m.rolesRemoved.length > 0).length;
        Logger.logEvent("MemberSync", `Sync run complete [mode=${mode}]`, {
            synced,
            skipped,
            errors,
            nicknameErrors,
            nickUpdated,
            roleRowsWithChanges: roleRows,
            detailRows: memberResults.length,
        });

        return { synced, skipped, errors, nicknameErrors, memberResults, skippedMembers };
    }

    private async syncMemberRoles(
        member: GuildMember,
        record: {
            Assignment: string | null;
            Rank: string | null;
            MOS: string | null;
            trainedMOS: string[];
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
            const addFromMapping = (map: Record<string, string | string[]>, key: string | null | undefined) => {
                if (!key) return;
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

            addFromMapping(this.mappings.assignments, record.Assignment);
            addFromMapping(this.mappings.ranks, record.Rank);
            addFromMapping(this.mappings.mos, record.MOS);

            for (const trained of record.trainedMOS) {
                addFromMapping(this.mappings.trainedMOS, trained);
            }

            const userRoles = record.User?.role ?? [];
            for (const appRole of userRoles) {
                addFromMapping(this.mappings.sshops, appRole);
            }

            const managed = this.managedRoleIds;
            const currentRoleIds = new Set(member.roles.cache.map((r) => r.id));

            toAdd = [...desiredRoleIds].filter((id) => !currentRoleIds.has(id));
            toRemove = [...managed].filter((id) => currentRoleIds.has(id) && !desiredRoleIds.has(id));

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
        const nicknamePrevious: string | null = member.nickname ?? null;
        let nicknameNew: string | null = null;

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
                    console.log(`[RoleSync] Skipped nickname (guild owner): ${member.user.tag}`);
                    Logger.logEvent("MemberSync", `Nickname skipped (guild owner): ${member.user.tag}`, {
                        discordUserId: member.id,
                        before: nicknamePrevious ?? "",
                        target: desiredNick,
                    });
                } else if (!member.manageable) {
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
                        await setGuildMemberNickname(member, desiredNick, "BD Malcom member sync");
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
            nicknamePrevious,
            nicknameNew,
        };
    }
}
