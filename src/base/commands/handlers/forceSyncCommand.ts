import { ChatInputCommandInteraction, EmbedBuilder, MessageFlags, TextChannel } from "discord.js";
import { Logger } from "../../classes/Logger.js";
import type { MemberSyncMode } from "../../classes/RoleSyncService.js";
import { RoleSyncService } from "../../classes/RoleSyncService.js";
import type { INicknameSyncSettings, IRoleMappings } from "../../interfaces/iConfig.js";
import { postMemberSyncReport } from "../../lib/memberSyncDiscordReport.js";

function summaryTitleForMode(mode: MemberSyncMode): string {
    if (mode === "roles") return "Role sync complete";
    if (mode === "nicknames") return "Nickname sync complete";
    return "Member sync complete";
}

function footerLabelForMode(mode: MemberSyncMode): string {
    if (mode === "roles") return "Mode: roles only";
    if (mode === "nicknames") return "Mode: nicknames only";
    return "Mode: roles + nicknames";
}

function deferMessageForMode(mode: MemberSyncMode): string {
    if (mode === "roles") return "Starting role-only sync… results will post here and in the logs channel when complete.";
    if (mode === "nicknames") return "Starting nickname-only sync… results will post here and in the logs channel when complete.";
    return "Starting full member sync (roles + nicknames)… results will post here and in the logs channel when complete.";
}

export async function handleForceMemberSync(
    interaction: ChatInputCommandInteraction,
    roleMappings: IRoleMappings,
    nicknameSync: INicknameSyncSettings,
    logsChannelId: string,
    mode: MemberSyncMode,
    onSyncStart: () => void,
    onSyncEnd: () => void,
    processQueuedLeaves: () => Promise<void>,
): Promise<void> {
    // Claim the sync lock before any await so concurrent /forcesync + auto-sync cannot both enter.
    onSyncStart();

    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (err) {
        onSyncEnd();
        throw err;
    }

    const guild = interaction.guild;
    if (!guild) {
        onSyncEnd();
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    await interaction.editReply(deferMessageForMode(mode));

    (async () => {
        try {
            const roleSync = new RoleSyncService(guild, roleMappings, nicknameSync);
            const result = await roleSync.syncAllRoles(mode);
            console.log(
                `[ForceSync] Complete [${mode}] — synced: ${result.synced}, skipped: ${result.skipped}, errors: ${result.errors}, nicknameErrors: ${result.nicknameErrors}`,
            );

            Logger.logEvent("ForceSync", `Manual sync finished [${mode}]`, {
                synced: result.synced,
                skipped: result.skipped,
                errors: result.errors,
                nicknameErrors: result.nicknameErrors,
                nickUpdated: result.memberResults.filter((m) => m.nicknameChanged).length,
                nickSkippedBlocked: result.memberResults.filter((m) => m.nicknameApplySkipped).length,
                roleRows: result.memberResults.filter((m) => m.rolesAdded.length || m.rolesRemoved.length).length,
            });

            const nickSkippedBlocked = result.memberResults.filter((m) => m.nicknameApplySkipped).length;

            const summaryEmbed = new EmbedBuilder()
                .setTitle(mode === "full" ? "Force sync complete" : mode === "roles" ? "Force role sync complete" : "Force nickname sync complete")
                .setColor(result.errors > 0 || result.nicknameErrors > 0 ? 0xffa500 : 0x00ae86)
                .addFields(
                    { name: "Synced", value: `${result.synced}`, inline: true },
                    { name: "Skipped", value: `${result.skipped}`, inline: true },
                    { name: "Errors", value: `${result.errors}`, inline: true },
                    { name: "Nickname errors", value: `${result.nicknameErrors}`, inline: true },
                    {
                        name: "Nicknames updated",
                        value: `${result.memberResults.filter((m) => m.nicknameChanged).length}`,
                        inline: true,
                    },
                    {
                        name: "Nickname skipped (blocked)",
                        value: `${nickSkippedBlocked}`,
                        inline: true,
                    },
                    {
                        name: "Members in detail",
                        value: `${result.memberResults.length}`,
                        inline: true,
                    },
                )
                .setFooter({ text: `${footerLabelForMode(mode)} · Nickname before/after: see bot log file` })
                .setTimestamp();

            await interaction.editReply({ embeds: [summaryEmbed] });

            try {
                const logsChannel = await interaction.client.channels.fetch(logsChannelId);
                if (logsChannel instanceof TextChannel) {
                    await postMemberSyncReport(logsChannel, result, {
                        summaryTitle: summaryTitleForMode(mode),
                        syncModeLabel: footerLabelForMode(mode),
                    });
                }
            } catch (err) {
                console.error("[ForceSync] Failed to post to logs channel:", err);
            }
        } catch (err) {
            console.error("[ForceSync] Error:", err);
            try {
                await interaction.editReply("Failed to run force sync. Check logs for details.");
            } catch {
                // ignore edit errors (interaction might be gone)
            }
        } finally {
            onSyncEnd();
            await processQueuedLeaves();
        }
    })();
}

/** @deprecated Prefer {@link handleForceMemberSync} with explicit mode; this calls full sync. */
export async function handleForceSync(
    interaction: ChatInputCommandInteraction,
    roleMappings: IRoleMappings,
    nicknameSync: INicknameSyncSettings,
    logsChannelId: string,
    onSyncStart: () => void,
    onSyncEnd: () => void,
    processQueuedLeaves: () => Promise<void>,
): Promise<void> {
    return handleForceMemberSync(
        interaction,
        roleMappings,
        nicknameSync,
        logsChannelId,
        "full",
        onSyncStart,
        onSyncEnd,
        processQueuedLeaves,
    );
}
