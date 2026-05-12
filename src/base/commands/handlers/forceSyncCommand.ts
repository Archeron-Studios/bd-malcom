import { ChatInputCommandInteraction, EmbedBuilder, MessageFlags, TextChannel } from "discord.js";
import {
    chunkSkippedMemberEmbedDescriptions,
    formatMemberSyncReportBlock,
    memberHadSyncReportableChanges,
    RoleSyncService,
} from "../../classes/RoleSyncService.js";
import type { SyncResult } from "../../classes/RoleSyncService.js";
import type { INicknameSyncSettings, IRoleMappings } from "../../interfaces/iConfig.js";

export async function handleForceSync(
    interaction: ChatInputCommandInteraction,
    roleMappings: IRoleMappings,
    nicknameSync: INicknameSyncSettings,
    logsChannelId: string,
    onSyncStart: () => void,
    onSyncEnd: () => void,
    processQueuedLeaves: () => Promise<void>,
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    await interaction.editReply("Starting role sync… results will be posted here and in the logs channel when complete.");

    onSyncStart();

    (async () => {
        try {
            const roleSync = new RoleSyncService(guild, roleMappings, nicknameSync);
            const result = await roleSync.syncAllRoles();
            console.log(
                `[ForceSync] Complete — synced: ${result.synced}, skipped: ${result.skipped}, errors: ${result.errors}, nicknameErrors: ${result.nicknameErrors}`,
            );

            const summaryEmbed = new EmbedBuilder()
                .setTitle("Force Sync Complete")
                .setColor(result.errors > 0 || result.nicknameErrors > 0 ? 0xffa500 : 0x00ae86)
                .addFields(
                    { name: "Synced", value: `${result.synced}`, inline: true },
                    { name: "Skipped", value: `${result.skipped}`, inline: true },
                    { name: "Errors", value: `${result.errors}`, inline: true },
                    { name: "Nickname errors", value: `${result.nicknameErrors}`, inline: true },
                    { name: "Members Updated", value: `${result.memberResults.length}`, inline: true },
                )
                .setTimestamp();

            await interaction.editReply({ embeds: [summaryEmbed] });

            try {
                const logsChannel = await interaction.client.channels.fetch(logsChannelId);
                if (logsChannel instanceof TextChannel) {
                    await postSyncReport(logsChannel, result);
                }
            } catch (err) {
                console.error("[ForceSync] Failed to post to logs channel:", err);
            }

            onSyncEnd();
            await processQueuedLeaves();
        } catch (err) {
            console.error("[ForceSync] Error:", err);
            onSyncEnd();
            try {
                await interaction.editReply("Failed to run force sync. Check logs for details.");
            } catch {
                // ignore edit errors (interaction might be gone)
            }
        }
    })();
}

async function postSyncReport(channel: TextChannel, result: SyncResult): Promise<void> {
    const summaryEmbed = new EmbedBuilder()
        .setTitle("Role Sync Complete")
        .setColor(result.errors > 0 || result.nicknameErrors > 0 ? 0xffa500 : 0x00ae86)
        .addFields(
            { name: "Synced", value: `${result.synced}`, inline: true },
            { name: "Skipped", value: `${result.skipped}`, inline: true },
            { name: "Errors", value: `${result.errors}`, inline: true },
            { name: "Nickname errors", value: `${result.nicknameErrors}`, inline: true },
            { name: "Members Updated", value: `${result.memberResults.length}`, inline: true },
        )
        .setTimestamp();

    await channel.send({ embeds: [summaryEmbed] });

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

    const membersWithChanges = result.memberResults.filter(memberHadSyncReportableChanges);

    if (membersWithChanges.length === 0) return;

    const chunkSize = 10;
    for (let i = 0; i < membersWithChanges.length; i += chunkSize) {
        const chunk = membersWithChanges.slice(i, i + chunkSize);
        const lines = chunk.map((m) => formatMemberSyncReportBlock(m));

        const embed = new EmbedBuilder()
            .setTitle("Member sync updates")
            .setDescription(lines.join("\n\n"))
            .setColor(0x3498db)
            .setTimestamp();

        await channel.send({ embeds: [embed] });
    }
}
