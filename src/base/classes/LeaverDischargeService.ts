import { Prisma } from "@prisma/client";
import { PermissionFlagsBits, type Guild, type GuildMember } from "discord.js";
import type { INicknameSyncSettings, IRoleMappings } from "../interfaces/iConfig.js";
import {
    buildRanklessNickname,
    nicknamesAreEqual,
    stripRankPrefixFromNickname,
} from "../lib/nicknameFormat.js";
import prisma from "./Database.js";
import { Logger } from "./Logger.js";

export type LeaverRoleCategory = "staff" | "rank" | "mos" | "cert";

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
    rolesRemoved: LeaverRoleChange[];
    rolesFailed: LeaverRoleFailure[];
    nicknamePrevious: string | null;
    nicknameNew: string | null;
    nicknameChanged: boolean;
    nicknameSkipReason: LeaverNicknameSkipReason | null;
}

const DISCHARGE_REASON = "BD leaver discharge";
const PLACEHOLDER_ROLE_ID = "DISCORD_ROLE_ID_HERE";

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

function addMappedRoles(
    target: Map<string, LeaverRoleCategory>,
    map: Record<string, string | string[]> | undefined,
    category: LeaverRoleCategory,
): void {
    if (!map) return;
    for (const value of Object.values(map)) {
        const roleIds = Array.isArray(value) ? value : [value];
        for (const roleId of roleIds) {
            if (!roleId || roleId === PLACEHOLDER_ROLE_ID || target.has(roleId)) continue;
            target.set(roleId, category);
        }
    }
}

/** Staff (S-shops), rank, MOS, and cert (trained MOS) role IDs from role mappings. */
export function dischargeRoleIds(mappings: IRoleMappings): Map<string, LeaverRoleCategory> {
    const ids = new Map<string, LeaverRoleCategory>();
    addMappedRoles(ids, mappings.sshops, "staff");
    addMappedRoles(ids, mappings.ranks, "rank");
    addMappedRoles(ids, mappings.mos, "mos");
    addMappedRoles(ids, mappings.trainedMOS, "cert");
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

async function setGuildMemberNickname(member: GuildMember, nickname: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await member.setNickname(nickname, DISCHARGE_REASON);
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

export class LeaverDischargeService {
    constructor(
        private readonly guild: Guild,
        private readonly mappings: IRoleMappings,
        private readonly nicknameSync: INicknameSyncSettings,
    ) {}

    async discharge(input: { discordId: string; playerName?: string | null }): Promise<LeaverDischargeResult> {
        const member = await this.guild.members.fetch(input.discordId);
        const managed = dischargeRoleIds(this.mappings);
        const toRemove: LeaverRoleChange[] = [];

        for (const [roleId, category] of managed) {
            if (!member.roles.cache.has(roleId)) continue;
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
            rolesRemoved,
            rolesFailed,
            nicknamePrevious,
            nicknameNew,
            nicknameChanged,
            nicknameSkipReason,
        };

        Logger.logEvent("LeaverDischarge", `Discharged ${member.user.tag}`, {
            discordId: member.id,
            rolesRemoved: rolesRemoved.map((role) => `${role.category}:${role.name}`),
            rolesFailed: rolesFailed.map((role) => `${role.category}:${role.name}`),
            nicknamePrevious: nicknamePrevious ?? "",
            nicknameNew: nicknameChanged ? nicknameNew ?? "" : "",
            nicknameSkipReason: nicknameSkipReason ?? "",
        });

        console.log(
            `[LeaverDischarge] ${member.user.tag} — removed ${rolesRemoved.length}, failed ${rolesFailed.length}, nickname ${nicknameChanged ? `→ ${nicknameNew}` : nicknameSkipReason ?? "unchanged"}`,
        );

        return result;
    }
}
