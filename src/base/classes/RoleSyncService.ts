import type { Guild, GuildMember } from "discord.js";
import type { IRoleMappings } from "../interfaces/iConfig.js";
import prisma from "./Database.js";

export interface MemberSyncResult {
    discordUserId: string;
    tag: string;
    rolesAdded: string[];
    rolesRemoved: string[];
}

export interface SyncResult {
    synced: number;
    skipped: number;
    errors: number;
    memberResults: MemberSyncResult[];
}

export class RoleSyncService {
    private guild: Guild;
    private mappings: IRoleMappings;
    private get managedRoleIds(): Set<string> {
        const ids = new Set<string>();
        for (const map of [this.mappings.assignments, this.mappings.ranks, this.mappings.mos, this.mappings.trainedMOS]) {
            for (const roleId of Object.values(map)) {
                if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") {
                    ids.add(roleId);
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
            include: { Account: true },
        });

        console.log(`[RoleSync] Found ${serviceRecords.length} service records to process.`);
        let synced = 0;
        let skipped = 0;
        let errors = 0;
        const memberResults: MemberSyncResult[] = [];

        // Process in batches to avoid rate limits but still be fast
        const BATCH_SIZE = 10;
        for (let i = 0; i < serviceRecords.length; i += BATCH_SIZE) {
            const batch = serviceRecords.slice(i, i + BATCH_SIZE);
            
            // Process batch in parallel
            const batchPromises = batch.map(async (record) => {
                try {
                    const discordUserId = record.DiscordID;

                    // Use cache instead of fetching (much faster!)
                    const member = this.guild.members.cache.get(discordUserId);
                    if (!member) {
                        return { type: 'skipped' as const };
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
                } else if (result.type === 'error') {
                    errors++;
                }
            }
        }

        console.log(`[RoleSync] Processed ${serviceRecords.length} records in batches of ${BATCH_SIZE}`);
        return { synced, skipped, errors, memberResults };
    }

    //check what roles they SHOULD have then gib
    private async syncMemberRoles(
        member: GuildMember,
        record: {
            Assignment: string | null;
            Rank: string | null;
            MOS: string | null;
            trainedMOS: string[];
        },
    ): Promise<MemberSyncResult> {
        const desiredRoleIds = new Set<string>();

        //  assignment
        if (record.Assignment) {
            const roleId = this.mappings.assignments[record.Assignment];
            if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") desiredRoleIds.add(roleId);
        }

        // rank
        if (record.Rank) {
            const roleId = this.mappings.ranks[record.Rank];
            if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") desiredRoleIds.add(roleId);
        }

        // primary MOS - think remove as trained mos does same shit #TODO: Talk rib
        if (record.MOS) {
            const roleId = this.mappings.mos[record.MOS];
            if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") desiredRoleIds.add(roleId);
        }

        // trainedMOS roles
        for (const trained of record.trainedMOS) {
            const roleId = this.mappings.trainedMOS[trained];
            if (roleId && roleId !== "DISCORD_ROLE_ID_HERE") desiredRoleIds.add(roleId);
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
