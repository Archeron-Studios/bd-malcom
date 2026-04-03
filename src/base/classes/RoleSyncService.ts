import type { Guild, GuildMember } from "discord.js";
import type { IRoleMappings } from "../interfaces/iConfig.js";
import prisma from "./Database.js";

export interface MemberSyncResult {
    discordUserId: string;
    tag: string;
    rolesAdded: string[];
    rolesRemoved: string[];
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

export class RoleSyncService {
    private guild: Guild;
    private mappings: IRoleMappings;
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

    constructor(guild: Guild, mappings: IRoleMappings) {
        this.guild = guild;
        this.mappings = mappings;
    }

    async syncAllRoles(): Promise<SyncResult> {
        console.log(`[RoleSync] Fetching all guild members...`);
        // Fetch ALL guild members at once (much faster than individual fetches)
        await this.guild.members.fetch();
        console.log(`[RoleSync] Guild members cached.`);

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
                    },
                },
            },
        });

        console.log(`[RoleSync] Found ${serviceRecords.length} service records to process.`);
        let synced = 0;
        let skipped = 0;
        let errors = 0;
        const memberResults: MemberSyncResult[] = [];
        const skippedMembers: SkippedMemberInfo[] = [];

        // Process in batches to avoid rate limits but still be fast
        const BATCH_SIZE = 25;
        for (let i = 0; i < serviceRecords.length; i += BATCH_SIZE) {
            const batch = serviceRecords.slice(i, i + BATCH_SIZE);
            
            // Process batch in parallel
            const batchPromises = batch.map(async (record: (typeof serviceRecords)[number]) => {
                try {
                    const discordUserId = record.DiscordID;

                    // Use cache instead of fetching (much faster!)
                    const member = this.guild.members.cache.get(discordUserId);
                    if (!member) {
                        const siteName = record.User?.name ?? null;
                        console.log(
                            `[RoleSync] Skipped (not in guild): Rank=${record.Rank ?? "—"} siteName=${siteName ?? "—"} discordId=${discordUserId}`,
                        );
                        return {
                            type: 'skipped' as const,
                            info: {
                                discordUserId,
                                rank: record.Rank,
                                siteName,
                            } satisfies SkippedMemberInfo,
                        };
                    }

                    const result = await this.syncMemberRoles(member, record);
                    return { 
                        type: 'synced' as const, 
                        result,
                        hasChanges: result.rolesAdded.length > 0 || result.rolesRemoved.length > 0
                    };
                } catch (err) {
                    console.error(`[RoleSync] Error processing record ${record.id}:`, err);
                    return { type: 'error' as const };
                }
            });

            // Wait for batch to complete
            const batchResults = await Promise.all(batchPromises);
            
            // Aggregate results
            for (const result of batchResults) {
                if (result.type === 'synced') {
                    synced++;
                    if (result.hasChanges) {
                        memberResults.push(result.result);
                    }
                } else if (result.type === 'skipped') {
                    skipped++;
                    skippedMembers.push(result.info);
                } else if (result.type === 'error') {
                    errors++;
                }
            }
        }

        console.log(`[RoleSync] Processed ${serviceRecords.length} records in batches of ${BATCH_SIZE}`);
        return { synced, skipped, errors, memberResults, skippedMembers };
    }

    //check what roles they SHOULD have then gib
    private async syncMemberRoles(
        member: GuildMember,
        record: {
            Assignment: string | null;
            Rank: string | null;
            MOS: string | null;
            trainedMOS: string[];
            User: { role: string[]; name: string | null };
        },
    ): Promise<MemberSyncResult> {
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

        // assignment-based roles
        addFromMapping(this.mappings.assignments, record.Assignment);

        // rank-based roles
        addFromMapping(this.mappings.ranks, record.Rank);

        // primary MOS roles
        addFromMapping(this.mappings.mos, record.MOS);

        // trainedMOS roles
        for (const trained of record.trainedMOS) {
            addFromMapping(this.mappings.trainedMOS, trained);
        }

        // staff shop roles based on User.role array (e.g. "S1", "S2")
        const userRoles = record.User?.role ?? [];
        for (const appRole of userRoles) {
            addFromMapping(this.mappings.sshops, appRole);
        }

        const managed = this.managedRoleIds;
        const currentRoleIds = new Set(member.roles.cache.map((r) => r.id));

        // need to be added
        const toAdd = [...desiredRoleIds].filter((id) => !currentRoleIds.has(id));

        // remove #TODO: know if we NEED to remove roles (I think it will be cus assignment bullshit)
        const toRemove = [...managed].filter((id) => currentRoleIds.has(id) && !desiredRoleIds.has(id));

        if (toAdd.length > 0) {
            await member.roles.add(toAdd, "BD Malcom role sync");
            console.log(`[RoleSync] Added ${toAdd.length} role(s) to ${member.user.tag}`);
        }

        if (toRemove.length > 0) {
            await member.roles.remove(toRemove, "BD Malcom role sync");
            console.log(`[RoleSync] Removed ${toRemove.length} role(s) from ${member.user.tag}`);
        }


        // Cache bullshit claude did to help pass to new messge
        const resolveNames = (ids: string[]) =>
            ids.map((id) => this.guild.roles.cache.get(id)?.name ?? id);

        return {
            discordUserId: member.id,
            tag: member.user.tag,
            rolesAdded: resolveNames(toAdd),
            rolesRemoved: resolveNames(toRemove),
        };
    }
}
