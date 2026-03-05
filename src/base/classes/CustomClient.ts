import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, Client, EmbedBuilder, GatewayIntentBits, TextChannel } from "discord.js"
import type ICustomClient from "../interfaces/iCustomClient.js";
import type { IConfig } from "../interfaces/iConfig.js";
import { ConfigLoader } from "./ConfigLoader.js";
import { RoleSyncService } from "./RoleSyncService.js";
import type { SyncResult } from "./RoleSyncService.js";
import { registerCommands } from "../commands/registerCommands.js";
import { handleUploadPbo, handleSendPbo } from "../commands/handlers/uploadPboCommand.js";
import { handleGetRoleId } from "../commands/handlers/getRoleIdCommand.js";
import { handleForceSync } from "../commands/handlers/forceSyncCommand.js";
import { handleMemberLeave } from "../commands/handlers/memberLeaveHandler.js";
import { Logger } from "./Logger.js";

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
        // Initialize logger first
        Logger.initialize();
        Logger.logEvent('Bot', 'Initializing bot...');

        this.on("ready", async () => {
            console.log("Logged in");
            Logger.logEvent('Bot', `Logged in as ${this.user?.tag}`, { userId: this.user?.id });
            
            // Mark bot as ready immediately
            this.botIsFullyReady = true;
            console.log("[Bot] Bot is now ready and listening for events...");

            // Run initialization asynchronously (don't await here)
            // This allows the ready event to complete and Discord to start sending events
            this.runInitialization().catch(err => {
                console.error("[Bot] Error during initialization:", err);
                Logger.logError('Initialization', err);
            });
        });

        this.on("interactionCreate", async (interaction) => {
            if (!interaction.isChatInputCommand()) return;

            // Log the command execution
            Logger.logCommand(
                interaction.commandName,
                interaction.user.id,
                interaction.user.tag,
                interaction.guildId || undefined
            );

            switch (interaction.commandName) {
                case "getroleid":
                    await handleGetRoleId(interaction);
                    break;
                case "forcesync":
                    await handleForceSync(
                        interaction,
                        this.config.roleMappings,
                        this.config.channels.logs,
                        () => { this.isSyncing = true; },
                        () => { this.isSyncing = false; },
                        async () => {
                            if (this.memberLeaveQueue.length > 0) {
                                console.log(`[ForceSync] Processing ${this.memberLeaveQueue.length} queued member leave event(s)`);
                                // Use S2 channel for member leaves, fallback to hello channel
                                const s2Channel = await this.getS2Channel();
                                const targetChannel = s2Channel || await this.getHelloChannel();
                                for (const member of this.memberLeaveQueue) {
                                    await handleMemberLeave(member, targetChannel);
                                }
                                this.memberLeaveQueue = [];
                            }
                        }
                    );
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
            const timestamp = new Date().toISOString();
            console.log(`[MemberLeave] ========== EVENT TRIGGERED @ ${timestamp} ==========`);
            console.log(`[MemberLeave] User: ${member.user?.tag} (${member.user?.id})`);
            console.log(`[MemberLeave] Current isSyncing value: ${this.isSyncing}`);
            console.log(`[MemberLeave] Current queue size: ${this.memberLeaveQueue.length}`);
            
            // Log the member leave event
            Logger.logEvent('MemberLeave', `${member.user?.tag} left the server`, {
                userId: member.user?.id,
                queued: this.isSyncing
            });
            
            // Only queue if we're currently syncing
            if (this.isSyncing) {
                console.log(`[MemberLeave] QUEUED - Sync in progress, adding to queue`);
                this.memberLeaveQueue.push(member);
                console.log(`[MemberLeave] New queue size: ${this.memberLeaveQueue.length}`);
                console.log(`[MemberLeave] Member ${member.user?.tag} will be processed after sync completes`);
                return;
            }
            
            console.log(`[MemberLeave] Processing immediately (no sync in progress)...`);
            // Use S2 channel for member leaves, fallback to hello channel
            const s2Channel = await this.getS2Channel();
            const targetChannel = s2Channel || await this.getHelloChannel();
            await handleMemberLeave(member, targetChannel);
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
            this.isSyncing = true;
            console.log("[AutoSync] isSyncing flag set to TRUE");
            console.log("[AutoSync] Starting role sync...");
            Logger.logEvent('AutoSync', 'Starting scheduled role sync');
            
            // Use logs channel for sync reports, fallback to hello channel
            const logsChannel = await this.getLogsChannel();
            const targetChannel = logsChannel || await this.getHelloChannel();
            await this.syncRoles(targetChannel);
            
            console.log("[AutoSync] Role sync complete.");
            console.log("[AutoSync] isSyncing flag set to FALSE");
            Logger.logEvent('AutoSync', 'Scheduled role sync completed');
            this.isSyncing = false;

            // Process any queued member leave events
            if (this.memberLeaveQueue.length > 0) {
                console.log(`[AutoSync] Processing ${this.memberLeaveQueue.length} queued member leave event(s)`);
                Logger.logEvent('AutoSync', `Processing ${this.memberLeaveQueue.length} queued member leave events`);
                // Use S2 channel for member leaves, fallback to hello channel
                const s2Channel = await this.getS2Channel();
                const memberLeaveChannel = s2Channel || await this.getHelloChannel();
                for (const member of this.memberLeaveQueue) {
                    await handleMemberLeave(member, memberLeaveChannel);
                }
                this.memberLeaveQueue = [];
            } else {
                console.log("[AutoSync] No queued member leave events to process.");
            }
        } catch (err) {
            console.error("[AutoSync] Error during scheduled sync:", err);
            Logger.logError('AutoSync', err);
            console.log("[AutoSync] isSyncing flag set to FALSE (due to error)");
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

    private async getChannelById(channelId: string, channelName: string = 'channel'): Promise<TextChannel | null> {
        if (!channelId) {
            console.warn(`[${channelName}] No channel ID configured, skipping.`);
            return null;
        }
        
        try {
            const channel = await this.channels.fetch(channelId);
            if (channel instanceof TextChannel) return channel;
            console.error(`[${channelName}] The configured channel is not a text channel.`);
            return null;
        } catch (err) {
            console.error(`[${channelName}] Failed to fetch channel:`, err);
            return null;
        }
    }

    // Helper methods for specific channels
    async getS1Channel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.s1, 'S1-development');
    }

    async getS2Channel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.s2, 'S2-recruitment');
    }

    async getS3Channel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.s3, 'S3-training');
    }

    async getS4Channel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.s4, 'S4-operations');
    }

    async getS5Channel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.s5, 'S5-media');
    }

    async getLogsChannel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.logs, 'Logs');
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
}