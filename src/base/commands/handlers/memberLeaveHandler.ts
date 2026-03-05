import { GuildMember, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, TextChannel } from "discord.js";
import type { PartialGuildMember } from "discord.js";
import prisma from "../../classes/Database.js";

export async function handleMemberLeave(
    member: GuildMember | PartialGuildMember,
    targetChannel: TextChannel | null
): Promise<void> {
    try {
        if (!targetChannel) {
            console.log("[MemberLeave] No target channel configured, skipping leave message.");
            return;
        }

        const user = member.user;
        
        // Query database for service record and core info
        let serviceName = "N/A";
        let squad = "N/A";
        let mos = "N/A";
        let wasInDatabase = false;
        let databaseUserId: string | null = null;
        
        try {
            // First check if user exists in the User table
            const dbUser = await prisma.user.findUnique({
                where: { discordId: user.id },
                include: {
                    bd_servicerecord: true,
                    bd_core: true
                }
            });

            if (dbUser) {
                databaseUserId = dbUser.id;
                
                // Check if they have a service record to determine BD membership
                if (dbUser.bd_servicerecord) {
                    wasInDatabase = true;
                    const rank = dbUser.bd_servicerecord.Rank || "Recruit";
                    const playerName = dbUser.bd_core?.Playername || dbUser.name || user.username;
                    squad = dbUser.bd_servicerecord.Assignment || "None";
                    mos = dbUser.bd_servicerecord.MOS || "None";
                    serviceName = `${rank} ${playerName}`;
                } else {
                    // User exists in DB but has no service record - not a BD member
                    wasInDatabase = false;
                    console.log(`[MemberLeave] User ${user.tag} exists in DB but has no service record`);
                }
            } else {
                console.log(`[MemberLeave] User ${user.tag} NOT found in database`);
            }
        } catch (dbErr) {
            console.error("[MemberLeave] Database query failed:", dbErr);
        }

        console.log(`[MemberLeave] wasInDatabase flag: ${wasInDatabase}`);

        // Create different embeds based on BD membership
        let embed: EmbedBuilder;
        const messageOptions: any = {};

        if (wasInDatabase) {
            // Full embed for BD members
            embed = new EmbedBuilder()
                .setTitle("BD Member Left")
                .setDescription(`**${user.username}** has left the server`)
                .setColor(0xff6b6b) // Red color for leaving
                .addFields(
                    { name: "User", value: user.username, inline: true },
                    { name: "UserIDName", value: user.tag, inline: true },
                    { name: "UID", value: user.id, inline: true },
                    { name: "Is User Bot?", value: user.bot ? "True" : "False", inline: true },
                    { name: "Is a BD Member?", value: "Yes", inline: false },
                    { name: "Service Name", value: serviceName, inline: true },
                    { name: "Squad", value: squad, inline: true },
                    { name: "MOS", value: mos, inline: true },
                )
                .setThumbnail(user.displayAvatarURL({ size: 128 }))
                .setTimestamp();

            // Add profile button for BD members
            const profileButton = new ButtonBuilder()
                .setLabel("View Profile")
                .setStyle(ButtonStyle.Link)
                .setURL(`https://blackdagger.org/profile/${databaseUserId}`);

            const row = new ActionRowBuilder<ButtonBuilder>()
                .addComponents(profileButton);

            messageOptions.embeds = [embed];
            messageOptions.components = [row];
        } else {
            // Simple embed for non-BD members
            embed = new EmbedBuilder()
                .setTitle("Member Left")
                .setDescription(`**${user.username}** has left the server`)
                .setColor(0xff6b6b) // Red color for leaving
                .addFields(
                    { name: "User", value: user.username, inline: true },
                    { name: "UserIDName", value: user.tag, inline: true },
                    { name: "UID", value: user.id, inline: true },
                    { name: "Is User Bot?", value: user.bot ? "True" : "False", inline: true },
                    { name: "Is a BD Member?", value: "No", inline: true },
                )
                .setThumbnail(user.displayAvatarURL({ size: 128 }))
                .setTimestamp();

            messageOptions.embeds = [embed];
        }

        await targetChannel.send(messageOptions);
        console.log(`[MemberLeave] Message sent to ${targetChannel.name} for ${user.tag} (${user.id}). Service Name: ${serviceName}`);
    } catch (err) {
        console.error("[MemberLeave] Failed to send leave message:", err);
    }
}
