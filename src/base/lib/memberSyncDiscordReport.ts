import { EmbedBuilder, type TextChannel } from "discord.js";
import { chunkSkippedMemberEmbedDescriptions } from "../classes/RoleSyncService.js";
import type { MemberSyncResult, SyncResult } from "../classes/RoleSyncService.js";

function nickLabel(s: string | null): string {
    if (s === null || s === undefined) {
        return "(none)";
    }
    const t = s.trim();
    return t === "" ? "(none)" : t;
}

/** Members with a successful nickname write or a failed attempt. */
export function memberHadNicknameReportable(m: MemberSyncResult): boolean {
    return m.nicknameChanged || m.nicknameSyncFailed;
}

export function formatNicknameDiscordBlock(m: MemberSyncResult): string {
    if (m.nicknameChanged) {
        return `<@${m.discordUserId}> (${m.tag})\n**Before:** \`${nickLabel(m.nicknamePrevious)}\`\n**After:** \`${m.nicknameNew ?? ""}\``;
    }
    if (m.nicknameSyncFailed) {
        return `<@${m.discordUserId}> (${m.tag})\n**Before:** \`${nickLabel(m.nicknamePrevious)}\`\n**Failed target:** \`${m.nicknameNew ?? "?"}\``;
    }
    return "";
}

export function memberHadRoleReportableChanges(m: MemberSyncResult): boolean {
    return m.rolesAdded.length > 0 || m.rolesRemoved.length > 0;
}

export function formatRoleOnlyDiscordBlock(m: MemberSyncResult): string {
    const parts: string[] = [];
    if (m.rolesAdded.length > 0) {
        parts.push(`+ ${m.rolesAdded.join(", ")}`);
    }
    if (m.rolesRemoved.length > 0) {
        parts.push(`- ${m.rolesRemoved.join(", ")}`);
    }
    if (parts.length === 0) {
        return "";
    }
    return `<@${m.discordUserId}> (${m.tag})\n${parts.join("\n")}`;
}

const NICK_EMBED_CHUNK = 6;
const ROLE_EMBED_CHUNK = 10;

/**
 * Posts summary, skipped list, nickname detail embed(s), then role-only embed(s).
 */
export async function postMemberSyncReport(
    channel: TextChannel,
    result: SyncResult,
    options: { summaryTitle: string; syncModeLabel?: string },
): Promise<void> {
    const nickOk = result.memberResults.filter((m) => m.nicknameChanged).length;
    const nickFailRows = result.memberResults.filter((m) => m.nicknameSyncFailed).length;
    const roleTouch = result.memberResults.filter(memberHadRoleReportableChanges).length;

    const summary = new EmbedBuilder()
        .setTitle(options.summaryTitle)
        .setColor(result.errors > 0 || result.nicknameErrors > 0 ? 0xffa500 : 0x00ae86)
        .addFields(
            { name: "Synced", value: `${result.synced}`, inline: true },
            { name: "Skipped", value: `${result.skipped}`, inline: true },
            { name: "Errors", value: `${result.errors}`, inline: true },
            { name: "Nickname errors", value: `${result.nicknameErrors}`, inline: true },
            { name: "Nicknames updated", value: `${nickOk}`, inline: true },
            { name: "Nickname failures", value: `${nickFailRows}`, inline: true },
            { name: "Role rows changed", value: `${roleTouch}`, inline: true },
            { name: "Members in detail", value: `${result.memberResults.length}`, inline: true },
        )
        .setTimestamp();

    if (options.syncModeLabel) {
        summary.setFooter({ text: options.syncModeLabel });
    }

    await channel.send({ embeds: [summary] });

    const skippedChunks = chunkSkippedMemberEmbedDescriptions(result.skippedMembers ?? []);
    for (let i = 0; i < skippedChunks.length; i++) {
        const chunkText = skippedChunks[i] ?? "";
        const title =
            skippedChunks.length === 1
                ? "Skipped (not in guild)"
                : `Skipped (not in guild) — part ${i + 1}/${skippedChunks.length}`;
        const skippedEmbed = new EmbedBuilder()
            .setTitle(title)
            .setDescription(chunkText)
            .setColor(0x95a5a6)
            .setFooter({ text: "Rank · site name · Discord mention" })
            .setTimestamp();
        await channel.send({ embeds: [skippedEmbed] });
    }

    const nickMembers = result.memberResults.filter(memberHadNicknameReportable);
    if (nickMembers.length > 0) {
        for (let i = 0; i < nickMembers.length; i += NICK_EMBED_CHUNK) {
            const chunk = nickMembers.slice(i, i + NICK_EMBED_CHUNK);
            const lines = chunk.map((m) => formatNicknameDiscordBlock(m)).filter((s) => s.length > 0);
            const parts = Math.ceil(nickMembers.length / NICK_EMBED_CHUNK);
            const title =
                parts <= 1 ? "Nickname changes" : `Nickname changes — part ${Math.floor(i / NICK_EMBED_CHUNK) + 1}/${parts}`;
            const embed = new EmbedBuilder()
                .setTitle(title)
                .setDescription(lines.join("\n\n"))
                .setColor(0x5865f2)
                .setTimestamp();
            await channel.send({ embeds: [embed] });
        }
    }

    const roleMembers = result.memberResults.filter(memberHadRoleReportableChanges);
    if (roleMembers.length > 0) {
        for (let i = 0; i < roleMembers.length; i += ROLE_EMBED_CHUNK) {
            const chunk = roleMembers.slice(i, i + ROLE_EMBED_CHUNK);
            const lines = chunk.map((m) => formatRoleOnlyDiscordBlock(m)).filter((s) => s.length > 0);
            const parts = Math.ceil(roleMembers.length / ROLE_EMBED_CHUNK);
            const title =
                parts <= 1 ? "Role changes" : `Role changes — part ${Math.floor(i / ROLE_EMBED_CHUNK) + 1}/${parts}`;
            const embed = new EmbedBuilder()
                .setTitle(title)
                .setDescription(lines.join("\n\n"))
                .setColor(0x3498db)
                .setTimestamp();
            await channel.send({ embeds: [embed] });
        }
    }
}
