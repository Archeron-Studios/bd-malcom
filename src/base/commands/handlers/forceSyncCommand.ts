import { ChatInputCommandInteraction, EmbedBuilder, MessageFlags, TextChannel } from "discord.js";
import { chunkSkippedMemberEmbedDescriptions, RoleSyncService } from "../../classes/RoleSyncService.js";
import type { SyncResult } from "../../classes/RoleSyncService.js";
import type { IRoleMappings } from "../../interfaces/iConfig.js";

export async function handleForceSync(
    interaction: ChatInputCommandInteraction,
    roleMappings: IRoleMappings,
    logsChannelId: string,
    onSyncStart: () => void,
    onSyncEnd: () => void,
    processQueuedLeaves: () => Promise<void>
): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    // Give the user quick feedback so the command appears responsive.
    await interaction.editReply("Starting role sync… results will be posted here and in the logs channel when complete.");

    onSyncStart();

    // Run the heavy work asynchronously so the interaction responds quickly.
    (async () => {
        try {
            const roleSync = new RoleSyncService(guild, roleMappings);
            const result = await roleSync.syncAllRoles();
            console.log(`[ForceSync] Complete — synced: ${result.synced}, skipped: ${result.skipped}, errors: ${result.errors}`);
            
            const summaryEmbed = new EmbedBuilder()
                .setTitle("Force Sync Complete")
                .setColor(result.errors > 0 ? 0xffa500 : 0x00ae86)
                .addFields(
                    { name: "Synced", value: `${result.synced}`, inline: true },
                    { name: "Skipped", value: `${result.skipped}`, inline: true },
                    { name: "Errors", value: `${result.errors}`, inline: true },
                    { name: "Members Updated", value: `${result.memberResults.length}`, inline: true },
                )
                .setTimestamp();

            await interaction.editReply({ embeds: [summaryEmbed] });

            // Post detailed report to logs channel
            try {
                const logsChannel = await interaction.client.channels.fetch(logsChannelId);
                if (logsChannel instanceof TextChannel) {
                    await postSyncReport(logsChannel, result);
                }
            } catch (err) {
                console.error("[ForceSync] Failed to post to logs channel:", err);
            }

            // Process any queued member leave events after sync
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
    // Summary embed
    const summaryEmbed = new EmbedBuilder()
        .setTitle("Role Sync Complete")
        .setColor(result.errors > 0 ? 0xffa500 : 0x00ae86)
        .addFields(
            { name: "Synced", value: `${result.synced}`, inline: true },
            { name: "Skipped", value: `${result.skipped}`, inline: true },
            { name: "Errors", value: `${result.errors}`, inline: true },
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

    const membersWithChanges = result.memberResults.filter(
        (m) => m.rolesAdded.length > 0 || m.rolesRemoved.length > 0
    );

    if (membersWithChanges.length === 0) return;

    // limit for members is 10 #TODO: may need to remove this extra message part for who had roles assigned
    const chunkSize = 10;
    for (let i = 0; i < membersWithChanges.length; i += chunkSize) {
        const chunk = membersWithChanges.slice(i, i + chunkSize);
        const lines: string[] = [];

        for (const member of chunk) {
            const parts: string[] = [];
            if (member.rolesAdded.length > 0) {
                parts.push(`+ ${member.rolesAdded.join(", ")}`);
            }
            if (member.rolesRemoved.length > 0) {
                parts.push(`- ${member.rolesRemoved.join(", ")}`);
            }
            lines.push(`<@${member.discordUserId}> has been updated:\n${parts.join("\n")}`);
        }

        const embed = new EmbedBuilder()
            .setTitle("Member Role Updates")
            .setDescription(lines.join("\n\n"))
            .setColor(0x3498db)
            .setTimestamp();

        await channel.send({ embeds: [embed] });
    }
}
