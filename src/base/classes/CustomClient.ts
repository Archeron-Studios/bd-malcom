import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, Client, EmbedBuilder, GatewayIntentBits, TextChannel } from "discord.js"
import type ICustomClient from "../interfaces/iCustomClient.js";
import type { IConfig } from "../interfaces/iConfig.js";
import { ConfigLoader } from "./ConfigLoader.js";
import { RoleSyncService } from "./RoleSyncService.js";
import type { SyncResult } from "./RoleSyncService.js";
import { registerCommands } from "../commands/registerCommands.js";
import prisma from "./Database.js";
import { handleUploadPbo, handleSendPbo } from "../commands/handlers/uploadPboCommand.js";

export default class CustomClient extends Client implements ICustomClient {
    config: IConfig;
    private botIsFullyReady: boolean = false;
    private isSyncing: boolean = false;
    private memberLeaveQueue: Array<import("discord.js").GuildMember | import("discord.js").PartialGuildMember> = [];

    constructor() {
        super({intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]});
        this.config = ConfigLoader.loadConfig();
    }

    Init(): void {
        this.on("ready", async () => {
            console.log("Logged in");
            
            // Mark bot as ready immediately
            this.botIsFullyReady = true;
            console.log("[Bot] Bot is now ready and listening for events...");

            // Run initialization asynchronously (don't await here)
            // This allows the ready event to complete and Discord to start sending events
            this.runInitialization().catch(err => {
                console.error("[Bot] Error during initialization:", err);
            });
        });

        this.on("interactionCreate", async (interaction) => {
            if (!interaction.isChatInputCommand()) return;

            switch (interaction.commandName) {
                case "getroleid":
                    await this.handleGetRoleId(interaction);
                    break;
                case "forcesync":
                    await this.handleForceSync(interaction);
                    break;
                case "uploadpbo":
                    await handleUploadPbo(interaction);
                    break;
                case "sendpbo":
                    await handleSendPbo(interaction);
                    break;
            }
        });

        this.on("guildMemberRemove", async (member) => {
            console.log(`[MemberLeave] ========== EVENT TRIGGERED ==========`);
            console.log(`[MemberLeave] User: ${member.user?.tag} (${member.user?.id})`);
            console.log(`[MemberLeave] isSyncing: ${this.isSyncing}`);
            
            // Only queue if we're currently syncing
            if (this.isSyncing) {
                console.log(`[MemberLeave] QUEUED (sync in progress)`);
                this.memberLeaveQueue.push(member);
                console.log(`[MemberLeave] Queue size: ${this.memberLeaveQueue.length}`);
                return;
            }
            
            console.log(`[MemberLeave] Processing immediately...`);
            await this.handleMemberLeave(member);
        });

        this.login(this.config.token)
            .catch((err) => console.error(err));
    }

    private async runInitialization(): Promise<void> {
        console.log("[Bot] Starting initialization...");

        // register commands
        await registerCommands(this.config.token, this.config.clientId, this.config.guildId);

        const helloChannel = await this.getHelloChannel();
        await this.sendHelloWorld(helloChannel);
        
        console.log("[Bot] Initialization complete!");
        console.log("[Bot] Setting up automatic role sync (every 60 minutes)...");
        
        // Schedule automatic sync every 60 minutes
        this.scheduleRoleSync();
    }

    private scheduleRoleSync(): void {
        // Run sync immediately on startup
        setTimeout(async () => {
            console.log("[AutoSync] Running initial role sync...");
            await this.runScheduledSync();
        }, 5000); // 5 second delay after startup

        // Then run every 60 minutes
        setInterval(async () => {
            console.log("[AutoSync] Running scheduled role sync...");
            await this.runScheduledSync();
        }, 60 * 60 * 1000); // 60 minutes in milliseconds

        console.log("[Bot] Automatic role sync scheduled (every 60 minutes)");
    }

    private async runScheduledSync(): Promise<void> {
        try {
            const helloChannel = await this.getHelloChannel();
            
            this.isSyncing = true;
            console.log("[AutoSync] Starting role sync...");
            
            await this.syncRoles(helloChannel);
            
            this.isSyncing = false;
            console.log("[AutoSync] Role sync complete.");

            // Process any queued member leave events
            if (this.memberLeaveQueue.length > 0) {
                console.log(`[AutoSync] Processing ${this.memberLeaveQueue.length} queued member leave event(s)`);
                for (const member of this.memberLeaveQueue) {
                    await this.handleMemberLeave(member);
                }
                this.memberLeaveQueue = [];
            }
        } catch (err) {
            console.error("[AutoSync] Error during scheduled sync:", err);
            this.isSyncing = false;
        }
    }

    private async getHelloChannel(): Promise<TextChannel | null> {
        try {
            const channel = await this.channels.fetch(this.config.helloChannelId);
            if (channel instanceof TextChannel) return channel;
            console.error("The configured hello channel is not a text channel.");
            return null;
        } catch (err) {
            console.error("Failed to fetch hello channel:", err);
            return null;
        }
    }

    private async sendHelloWorld(channel: TextChannel | null): Promise<void> {
        if (!channel) return;
        try {
            const embed = new EmbedBuilder()
                .setTitle("BD Bot Online")
                .setDescription("Malcom initalising")
                .setColor(0x00ae86)
                .setTimestamp()

            await channel.send({ embeds: [embed] });
        } catch (err) {
            console.error("Failed to send Hello World message:", err);
        }
    }

    private async syncRoles(channel: TextChannel | null): Promise<void> {
        try {
            const guild = await this.guilds.fetch(this.config.guildId);
            const roleSync = new RoleSyncService(guild, this.config.roleMappings);

            console.log("[RoleSync] Starting role sync...");
            const result = await roleSync.syncAllRoles();
            console.log(`[RoleSync] Complete — synced: ${result.synced}, skipped: ${result.skipped}, errors: ${result.errors}`);

            if (channel) {
                await this.postSyncReport(channel, result);
            }
        } catch (err) {
            console.error("[RoleSync] Failed to run role sync:", err);
            if (channel) {
                const errorEmbed = new EmbedBuilder()
                    .setTitle("⚠️ Role Sync Failed")
                    .setDescription("An error occurred while syncing roles. Check logs for details.")
                    .setColor(0xff0000)
                    .setTimestamp();
                await channel.send({ embeds: [errorEmbed] }).catch(() => {});
            }
        }
    }

    private async postSyncReport(channel: TextChannel, result: SyncResult): Promise<void> {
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

    private async handleGetRoleId(interaction: import("discord.js").ChatInputCommandInteraction): Promise<void> {
        await interaction.deferReply();

        try {
            const guild = interaction.guild;
            if (!guild) {
                await interaction.editReply("This command can only be used in a server.");
                return;
            }

            // Fetch all roles
            const roles = await guild.roles.fetch();
            const sorted = [...roles.values()].sort((a, b) => b.position - a.position);

            // CSV
            const csvLines = ["Role Name,Role ID,Color,Members,Mentionable"];
            for (const role of sorted) {
                const safeName = `"${role.name.replace(/"/g, '""')}"`;
                csvLines.push(`${safeName},${role.id},${role.hexColor},${role.members.size},${role.mentionable}`);
            }
            const csvContent = csvLines.join("\n");

            const buffer = Buffer.from(csvContent, "utf-8");
            const attachment = new AttachmentBuilder(buffer, { name: "server_roles.csv" });

            const embed = new EmbedBuilder()
                .setTitle("Server Roles Export")
                .setDescription(`Exported **${sorted.length}** roles to CSV.`)
                .setColor(0x3498db)
                .setTimestamp();

            await interaction.editReply({ embeds: [embed], files: [attachment] });
        } catch (err) {
            console.error("[GetRoleId] Error:", err);
            await interaction.editReply("Failed to generate roles CSV. Check logs for details.");
        }
    }

    private async handleForceSync(interaction: import("discord.js").ChatInputCommandInteraction): Promise<void> {
        await interaction.deferReply();

        try {
            const guild = interaction.guild;
            if (!guild) {
                await interaction.editReply("This command can only be used in a server.");
                return;
            }

            this.isSyncing = true;
            const roleSync = new RoleSyncService(guild, this.config.roleMappings);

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
            const helloChannel = await this.getHelloChannel();
            if (helloChannel) {
                await this.postSyncReport(helloChannel, result);
            }

            // Process any queued member leave events after sync
            this.isSyncing = false;
            if (this.memberLeaveQueue.length > 0) {
                console.log(`[ForceSync] Processing ${this.memberLeaveQueue.length} queued member leave event(s)`);
                for (const member of this.memberLeaveQueue) {
                    await this.handleMemberLeave(member);
                }
                this.memberLeaveQueue = [];
            }
        } catch (err) {
            console.error("[ForceSync] Error:", err);
            this.isSyncing = false;
            await interaction.editReply("Failed to run force sync. Check logs for details.");
        }
    }

    private async handleMemberLeave(member: import("discord.js").GuildMember | import("discord.js").PartialGuildMember): Promise<void> {
        try {
            const helloChannel = await this.getHelloChannel();
            if (!helloChannel) {
                console.log("[MemberLeave] No hello channel configured, skipping leave message.");
                return;
            }

            const user = member.user;
            
            // Query database for service record and core info
            let serviceName = "N/A";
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
                    wasInDatabase = true;
                    databaseUserId = dbUser.id;
                    
                    // Get rank and name from service record
                    if (dbUser.bd_servicerecord) {
                        const rank = dbUser.bd_servicerecord.Rank || "Recruit";
                        const playerName = dbUser.bd_core?.Playername || dbUser.name || user.username;
                        serviceName = `${rank} ${playerName}`;
                    } else if (dbUser.bd_core?.Playername) {
                        // If no service record but has core, use core playername
                        serviceName = dbUser.bd_core.Playername;
                    } else if (dbUser.name) {
                        // Fall back to user name
                        serviceName = dbUser.name;
                    }
                }
            } catch (dbErr) {
                console.error("[MemberLeave] Database query failed:", dbErr);
            }

            const embed = new EmbedBuilder()
                .setTitle("Member Left")
                .setDescription(`**${user.username}** has left the server`)
                .setColor(0xff6b6b) // Red color for leaving
                .addFields(
                    { name: "User", value: user.username, inline: true },
                    { name: "UserIDName", value: user.tag, inline: true },
                    { name: "UID", value: user.id, inline: true },
                    { name: "Is User Bot?", value: user.bot ? "True" : "False", inline: true },
                    { name: "Is a BD Member?", value: wasInDatabase ? "Yes" : "No", inline: true },
                    { name: "Service Name", value: serviceName, inline: true }
                )
                .setThumbnail(user.displayAvatarURL({ size: 128 }))
                .setTimestamp();

            // Create message options
            const messageOptions: any = { embeds: [embed] };

            // Add profile button if user is in database
            if (databaseUserId) {
                const profileButton = new ButtonBuilder()
                    .setLabel("View Profile")
                    .setStyle(ButtonStyle.Link)
                    .setURL(`https://blackdagger.org/profile/${databaseUserId}`);

                const row = new ActionRowBuilder<ButtonBuilder>()
                    .addComponents(profileButton);

                messageOptions.components = [row];
            }

            await helloChannel.send(messageOptions);
            console.log(`[MemberLeave] Message sent for ${user.tag} (${user.id}). Service Name: ${serviceName}`);
        } catch (err) {
            console.error("[MemberLeave] Failed to send leave message:", err);
        }
    }
}