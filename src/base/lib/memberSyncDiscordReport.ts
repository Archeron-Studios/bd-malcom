import { EmbedBuilder, type TextChannel } from "discord.js";
import { chunkSkippedMemberEmbedDescriptions } from "../classes/RoleSyncService.js";
import type {
    MemberSyncResult,
    NicknameAuditMemberRow,
    NicknameAuditResult,
    SyncResult,
} from "../classes/RoleSyncService.js";

function nickLabel(s: string | null): string {
    if (s === null || s === undefined) {
        return "(none)";
    }
    const t = s.trim();
    return t === "" ? "(none)" : t;
}

/** Members with nickname outcome worth listing (change, failure, or blocked apply). */
export function memberHadNicknameReportable(m: MemberSyncResult): boolean {
    return m.nicknameChanged || m.nicknameSyncFailed || m.nicknameApplySkipped;
}

export function formatNicknameDiscordBlock(m: MemberSyncResult): string {
    if (m.nicknameChanged) {
        return `<@${m.discordUserId}> (${m.tag})\n**Before:** \`${nickLabel(m.nicknamePrevious)}\`\n**After:** \`${m.nicknameNew ?? ""}\``;
    }
    if (m.nicknameSyncFailed) {
        return `<@${m.discordUserId}> (${m.tag})\n**Before:** \`${nickLabel(m.nicknamePrevious)}\`\n**Failed target:** \`${m.nicknameNew ?? "?"}\``;
    }
    if (m.nicknameApplySkipped) {
        const why =
            m.nicknameApplySkipReason === "guild_owner"
                ? "Guild owner (bot cannot rename)"
                : m.nicknameApplySkipReason === "not_manageable"
                  ? "Not manageable (raise bot role above theirs)"
                  : "Skipped";
        return `<@${m.discordUserId}> (${m.tag})\n**Before:** \`${nickLabel(m.nicknamePrevious)}\`\n**Target:** \`${m.nicknameNew ?? "?"}\`\n**${why}**`;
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
    const nickSkippedRows = result.memberResults.filter((m) => m.nicknameApplySkipped).length;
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
            { name: "Nickname skipped (blocked)", value: `${nickSkippedRows}`, inline: true },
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
                parts <= 1 ? "Nickname results" : `Nickname results — part ${Math.floor(i / NICK_EMBED_CHUNK) + 1}/${parts}`;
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

const NICKNAME_AUDIT_CHUNK = 6;

function formatNicknameAuditRow(m: NicknameAuditMemberRow): string {
    const cur = nickLabel(m.currentNickname);
    const want =
        m.desiredNickname !== null && m.desiredNickname !== undefined
            ? `\`${m.desiredNickname}\``
            : "`(no bd_core.Playername)`";
    return `<@${m.discordUserId}> (${m.tag})\n**Current:** \`${cur}\`\n**Expected:** ${want}`;
}

export function nicknameAuditSummaryEmbed(result: NicknameAuditResult): EmbedBuilder {
    const anyIssue =
        result.wouldChange +
            result.missingPlayerName +
            result.ownerMismatch +
            result.notManageableMismatch >
        0;
    const embed = new EmbedBuilder()
        .setTitle("Nickname check complete")
        .setColor(anyIssue ? 0xffa500 : 0x00ae86)
        .addFields(
            { name: "DB records", value: `${result.totalRecords}`, inline: true },
            { name: "In guild", value: `${result.inGuild}`, inline: true },
            { name: "Not in guild", value: `${result.notInGuild}`, inline: true },
            { name: "Match", value: `${result.match}`, inline: true },
            { name: "Would change", value: `${result.wouldChange}`, inline: true },
            { name: "Missing player name", value: `${result.missingPlayerName}`, inline: true },
            { name: "Owner (blocked)", value: `${result.ownerMismatch}`, inline: true },
            { name: "Not manageable", value: `${result.notManageableMismatch}`, inline: true },
        )
        .setFooter({ text: "Dry run — no nicknames were modified. Use /forcenamesync to apply." })
        .setTimestamp();

    if (result.missingPlayerName > result.missingPlayerNameRows.length) {
        embed.setDescription(
            `Showing ${result.missingPlayerNameRows.length} of ${result.missingPlayerName} members missing \`bd_core.Playername\` in the detail embeds below.`,
        );
    }

    return embed;
}

async function sendNicknameAuditChunks(
    channel: TextChannel,
    title: string,
    rows: NicknameAuditMemberRow[],
    color: number,
): Promise<void> {
    if (rows.length === 0) return;
    const parts = Math.ceil(rows.length / NICKNAME_AUDIT_CHUNK);
    for (let i = 0; i < rows.length; i += NICKNAME_AUDIT_CHUNK) {
        const chunk = rows.slice(i, i + NICKNAME_AUDIT_CHUNK);
        const lines = chunk.map(formatNicknameAuditRow).join("\n\n");
        const part = Math.floor(i / NICKNAME_AUDIT_CHUNK) + 1;
        const t = parts <= 1 ? title : `${title} — part ${part}/${parts}`;
        await channel.send({
            embeds: [new EmbedBuilder().setTitle(t).setDescription(lines).setColor(color).setTimestamp()],
        });
    }
}

/** Summary + chunked detail embeds (same style as member sync reports). */
export async function postNicknameAuditReport(channel: TextChannel, result: NicknameAuditResult): Promise<void> {
    await channel.send({ embeds: [nicknameAuditSummaryEmbed(result)] });
    await sendNicknameAuditChunks(channel, "Would update on /forcenamesync", result.wouldChangeRows, 0x5865f2);
    await sendNicknameAuditChunks(channel, "Guild owner (cannot rename)", result.ownerMismatchRows, 0xe67e22);
    await sendNicknameAuditChunks(channel, "Not manageable (role order)", result.notManageableRows, 0xe74c3c);
    await sendNicknameAuditChunks(
        channel,
        "Missing DB player name (bd_core.Playername)",
        result.missingPlayerNameRows,
        0x95a5a6,
    );
}
