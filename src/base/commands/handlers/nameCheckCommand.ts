import { ChatInputCommandInteraction, MessageFlags, TextChannel } from "discord.js";
import { Logger } from "../../classes/Logger.js";
import { RoleSyncService } from "../../classes/RoleSyncService.js";
import type { INicknameSyncSettings, IRoleMappings } from "../../interfaces/iConfig.js";
import { nicknameAuditSummaryEmbed, postNicknameAuditReport } from "../../lib/memberSyncDiscordReport.js";

export async function handleNameCheck(
    interaction: ChatInputCommandInteraction,
    roleMappings: IRoleMappings,
    nicknameSync: INicknameSyncSettings,
    logsChannelId: string,
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    await interaction.editReply(
        "Running nickname check… a summary will appear here; full details post to the logs channel.",
    );

    try {
        const roleSync = new RoleSyncService(guild, roleMappings, nicknameSync);
        const result = await roleSync.auditNicknames();

        console.log(
            `[NameCheck] Complete — inGuild: ${result.inGuild}, match: ${result.match}, wouldChange: ${result.wouldChange}, missingName: ${result.missingPlayerName}, owner: ${result.ownerMismatch}, notManageable: ${result.notManageableMismatch}`,
        );

        Logger.logEvent("NameCheck", "Manual nickname check finished", {
            inGuild: result.inGuild,
            match: result.match,
            wouldChange: result.wouldChange,
            missingPlayerName: result.missingPlayerName,
            ownerMismatch: result.ownerMismatch,
            notManageableMismatch: result.notManageableMismatch,
        });

        await interaction.editReply({ embeds: [nicknameAuditSummaryEmbed(result)] });

        try {
            const logsChannel = await interaction.client.channels.fetch(logsChannelId);
            if (logsChannel instanceof TextChannel) {
                await postNicknameAuditReport(logsChannel, result);
            }
        } catch (err) {
            console.error("[NameCheck] Failed to post to logs channel:", err);
        }
    } catch (err) {
        console.error("[NameCheck] Error:", err);
        Logger.logError("NameCheck", err);
        try {
            await interaction.editReply("Nickname check failed. Check server logs for details.");
        } catch {
            // ignore edit errors (interaction might be gone)
        }
    }
}
