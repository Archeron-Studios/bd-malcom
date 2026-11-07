import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ChannelType, Client, EmbedBuilder, GatewayIntentBits, Guild, MessageFlags, Partials, TextChannel } from "discord.js"
import type { Message, PartialMessage } from "discord.js";
import type ICustomClient from "../interfaces/iCustomClient.js";
import type { IConfig } from "../interfaces/iConfig.js";
import { ConfigLoader } from "./ConfigLoader.js";
import { collectMappedRoleIds, countMappedRolesOnGuild, RoleSyncService } from "./RoleSyncService.js";
import { registerCommands } from "../commands/registerCommands.js";
import { handleUploadPbo, handleSendPbo, handleSendPboAutocomplete, handleUploadPboInfoButton } from "../commands/handlers/uploadPboCommand.js";
import { archeronPanelUrl } from "../lib/archeronPanel.js";
import { handleGetRoleId } from "../commands/handlers/getRoleIdCommand.js";
import { handleForceMemberSync } from "../commands/handlers/forceSyncCommand.js";
import { handleNameCheck } from "../commands/handlers/nameCheckCommand.js";
import { postMemberSyncReport } from "../lib/memberSyncDiscordReport.js";
import { handleMemberLeave } from "../commands/handlers/memberLeaveHandler.js";
import { handleHoneypotCommand, handleHoneypotMessage } from "../commands/handlers/honeypotHandler.js";
import {
    handleMainOp,
    handleFunOp,
    handleGameNight,
    handleMainOpSignup,
    handleMainOpLoaButton,
    handleMainOpLoaModal,
    handleMainOpUnAttendButton,
    handleMainOpUnLoaButton,
    postMainOpToChannel,
    getNextScheduledMainOpPostTime,
    formatEasternDateTime,
    listDueScheduledMainOpEvents,
    handleCheckNextMainPost,
    MAX_SET_TIMEOUT_MS,
    handleClearSignups,
    handleResetAnnouncement,
    finalizeEndedOpSignups,
    rehydrateSignupAnnouncementState,
    type SignupEntry,
} from "../commands/handlers/mainOpCommand.js";
import { announcementsChannelIdForRegion, resolveOpRegion } from "../lib/opRegion.js";
import { Logger } from "./Logger.js";
import {
    ensureTrainingRequestPanel,
    handleTrainingRequestButton,
    handleTrainingRequestModal,
    handleTrainingRequestMosSelect,
} from "../commands/handlers/trainingRequestHandler.js";
import {
    handleReactionRoleClearAll,
    handleReactionRoleCommand,
    handleReactionRoleAdd,
    handleReactionRoleEmojiCleared,
    handleReactionRoleInteraction,
    handleReactionRoleRemove,
} from "../commands/handlers/reactionRoleHandler.js";
import { deleteReactionRolePanels } from "../lib/reactionRoles.js";
import { sendEloaReturnNotices } from "../lib/eloaReturnNotice.js";

export default class CustomClient extends Client implements ICustomClient {
    config: IConfig;
    private botIsFullyReady: boolean = false;
    private isSyncing: boolean = false;
    private memberLeaveQueue: Array<import("discord.js").GuildMember | import("discord.js").PartialGuildMember> = [];
    private mainOpSignupStore: Map<string, SignupEntry[]> = new Map<string, SignupEntry[]>();
    private mainOpScheduleTimeout: NodeJS.Timeout | null = null;
    private mainOpScheduleGeneration = 0;
    private syncRunning = false;
    private signupPurgeIntervalHandle: ReturnType<typeof setInterval> | null = null;
    private eloaReturnIntervalHandle: ReturnType<typeof setInterval> | null = null;
    private roleSyncInitialTimeout: ReturnType<typeof setTimeout> | null = null;
    private roleSyncIntervalHandle: ReturnType<typeof setInterval> | null = null;

    constructor() {
        super({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMembers,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.GuildMessageReactions,
                GatewayIntentBits.MessageContent,
            ],
            partials: [Partials.Message, Partials.Channel, Partials.GuildMember, Partials.Reaction, Partials.User],
        });
        this.config = ConfigLoader.loadConfig();
    }

    /** Sync in-memory config after `data/botSettings.json` is updated (e.g. admin UI save). */
    reloadRuntimeConfig(): void {
        this.config = ConfigLoader.getConfig();
        if (this.isReady()) {
            this.scheduleRoleSync();
            this.scheduleMainOpPosts();
            this.scheduleSignupPurge(false);
            this.scheduleEloaReturn(false);
            registerCommands(this.config.token, this.config.clientId, this.config.guildId, this.config)
                .catch((err) => console.error("[Commands] Failed to re-register commands after config reload:", err));
        }
    }

    Init(): void {
        // Initialize logger first
        Logger.initialize();
        Logger.logEvent('Bot', 'Initializing bot...');

        this.on("clientReady", async () => {
            console.log("Logged in");
            Logger.logEvent('Bot', `Logged in as ${this.user?.tag}`, { userId: this.user?.id });
            
            // Mark bot as ready immediately
            this.botIsFullyReady = true;
            console.log("[Bot] Bot is now ready and listening for events...");

            // Run initialization asynchronously (don't await here)
            // This allows the clientReady handler to return while long work continues
            this.runInitialization().catch((err) => {
                console.error("[Bot] Error during initialization:", err);
                Logger.logError('Initialization', err);
                void this.postStartupErrorToHello(err);
            });
        });

        this.on("interactionCreate", async (interaction) => {
            try {
                if (
                    (interaction.isButton() ||
                        interaction.isModalSubmit() ||
                        interaction.isRoleSelectMenu() ||
                        interaction.isStringSelectMenu()) &&
                    interaction.customId.startsWith("rr:")
                ) {
                    await handleReactionRoleInteraction(interaction, this.config);
                    return;
                }

                if (interaction.isButton()) {
                    await handleTrainingRequestButton(interaction);
                    await handleUploadPboInfoButton(interaction);
                    await handleMainOpSignup(interaction, this.mainOpSignupStore, this.config);
                    await handleMainOpLoaButton(interaction, this.config);
                    await handleMainOpUnAttendButton(interaction, this.mainOpSignupStore, this.config);
                    await handleMainOpUnLoaButton(interaction, this.mainOpSignupStore, this.config);
                    return;
                }

                if (interaction.isModalSubmit()) {
                    await handleMainOpLoaModal(interaction, this.mainOpSignupStore, this.config);
                    await handleTrainingRequestModal(interaction, this);
                    return;
                }

                if (interaction.isStringSelectMenu() && interaction.customId.startsWith("training_req_mos_select:")) {
                    await handleTrainingRequestMosSelect(interaction);
                    return;
                }

                if (interaction.isAutocomplete()) {
                    if (interaction.commandName === "sendpbo") {
                        if (!this.interactionMemberHasAnyRole(interaction, this.pboUploadAllowedRoleIds())) {
                            await interaction.respond([]).catch(() => undefined);
                            return;
                        }
                        await handleSendPboAutocomplete(interaction);
                    }
                    return;
                }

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
                case "forcerolesync":
                case "forcenamesync": {
                    if (!this.config.features.roleSyncEnabled) {
                        await interaction.reply({
                            content: "Role sync is currently disabled in bot settings.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.config.permissions.mainOpAdminRoleIds))) {
                        await interaction.reply({
                            content: "You do not have permission to use this sync command.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    if (this.syncRunning) {
                        await interaction.reply({
                            content: "A role sync is already in progress. Try again in a few minutes.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    // Set the lock synchronously before awaiting handleForceMemberSync (which may
                    // defer). handleForceMemberSync calls onSyncStart immediately as a second
                    // line of defense; onSyncEnd clears both flags when the sync finishes.
                    this.syncRunning = true;
                    this.isSyncing = true;
                    const syncMode =
                        interaction.commandName === "forcerolesync"
                            ? "roles"
                            : interaction.commandName === "forcenamesync"
                              ? "nicknames"
                              : "full";
                    await handleForceMemberSync(
                        interaction,
                        this.config.roleMappings,
                        this.config.nicknameSync,
                        this.config.channels.logs,
                        syncMode,
                        () => {
                            this.syncRunning = true;
                            this.isSyncing = true;
                        },
                        () => {
                            this.syncRunning = false;
                            this.isSyncing = false;
                        },
                        async () => {
                            await this.processMemberLeaveQueue();
                        },
                    );
                    break;
                }
                case "namecheck": {
                    if (!this.config.features.roleSyncEnabled) {
                        await interaction.reply({
                            content: "Role sync is currently disabled in bot settings.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.config.permissions.mainOpAdminRoleIds))) {
                        await interaction.reply({
                            content: "You do not have permission to use this command.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleNameCheck(
                        interaction,
                        this.config.roleMappings,
                        this.config.nicknameSync,
                        this.config.channels.logs,
                    );
                    break;
                }
                case "uploadpbo":
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.pboUploadAllowedRoleIds()))) {
                        await interaction.reply({
                            content: "You do not have permission to use /uploadpbo.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleUploadPbo(interaction);
                    break;
                case "sendpbo":
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.pboUploadAllowedRoleIds()))) {
                        await interaction.reply({
                            content: "You do not have permission to use /sendpbo.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleSendPbo(interaction);
                    break;
                case "mainop":
                    if (!this.config.features.operationCommandsEnabled) {
                        await interaction.reply({
                            content: "Operation commands are currently disabled in bot settings.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.config.permissions.mainOpAdminRoleIds))) {
                        await interaction.reply({
                            content: "You do not have permission to use /mainop.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleMainOp(interaction, this.mainOpSignupStore, this.config);
                    break;
                case "funop":
                    if (!this.config.features.operationCommandsEnabled) {
                        await interaction.reply({
                            content: "Operation commands are currently disabled in bot settings.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.config.permissions.zeusRequiredRoleIds))) {
                        await interaction.reply({
                            content: "You do not have permission to use /funop.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleFunOp(interaction, this.mainOpSignupStore, this.config);
                    break;
                case "gamenight":
                    if (!this.config.features.operationCommandsEnabled) {
                        await interaction.reply({
                            content: "Operation commands are currently disabled in bot settings.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.config.permissions.zeusRequiredRoleIds))) {
                        await interaction.reply({
                            content: "You do not have permission to use /gamenight.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleGameNight(interaction, this.mainOpSignupStore, this.config);
                    break;
                case "checknextmainpost":
                    if (!this.config.features.operationCommandsEnabled) {
                        await interaction.reply({
                            content: "Operation commands are currently disabled in bot settings.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleCheckNextMainPost(interaction, this.config);
                    break;
                case "clearsignups":
                    if (!this.config.features.operationCommandsEnabled) {
                        await interaction.reply({
                            content: "Operation commands are currently disabled in bot settings.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.config.permissions.mainOpAdminRoleIds))) {
                        await interaction.reply({
                            content: "You do not have permission to use /clearsignups.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleClearSignups(interaction, this.mainOpSignupStore, this.config);
                    break;
                case "resetannouncement":
                    if (!this.config.features.operationCommandsEnabled) {
                        await interaction.reply({
                            content: "Operation commands are currently disabled in bot settings.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    if (!(await this.memberHasAnyRequiredRole(interaction, this.config.permissions.mainOpAdminRoleIds))) {
                        await interaction.reply({
                            content: "You do not have permission to use /resetannouncement.",
                            flags: MessageFlags.Ephemeral,
                        });
                        break;
                    }
                    await handleResetAnnouncement(interaction, this.mainOpSignupStore, this.config);
                    break;
                case "honeypot":
                    await handleHoneypotCommand(interaction, this.config, () => this.reloadRuntimeConfig());
                    break;
                case "reactionrole":
                    await handleReactionRoleCommand(interaction, this.config);
                    break;
            }
            } catch (err) {
                Logger.logError("InteractionCreate", err);
                if (interaction.isRepliable()) {
                    const message = "Something went wrong while handling that interaction.";
                    if (interaction.deferred || interaction.replied) {
                        await interaction.editReply({ content: message }).catch(() => undefined);
                    } else {
                        await interaction
                            .reply({ content: message, flags: MessageFlags.Ephemeral })
                            .catch(() => undefined);
                    }
                }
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

        this.on("messageUpdate", async (oldMessage, newMessage) => {
            await this.logMessageEdit(oldMessage, newMessage);
        });

        this.on("messageDelete", async (message) => {
            await this.logMessageDelete(message);
        });

        this.on("messageCreate", async (message) => {
            await handleHoneypotMessage(message, this.config);
        });

        this.on("messageDelete", (message) => {
            deleteReactionRolePanels([message.id]);
        });

        this.on("messageDeleteBulk", (messages) => {
            deleteReactionRolePanels(messages.keys());
        });

        this.on("messageReactionAdd", (reaction, user) => {
            void handleReactionRoleAdd(reaction, user, this.config);
        });

        this.on("messageReactionRemove", (reaction, user) => {
            void handleReactionRoleRemove(reaction, user, this.config);
        });

        this.on("messageReactionRemoveEmoji", (reaction) => {
            void handleReactionRoleEmojiCleared(reaction);
        });

        this.on("messageReactionRemoveAll", (message) => {
            void handleReactionRoleClearAll(message);
        });

        this.on("guildMemberUpdate", async (oldMember, newMember) => {
            await this.logNicknameChange(oldMember, newMember);
        });

        this.on("channelCreate", async (channel) => {
            await this.logChannelCreate(channel);
        });

        this.on("channelDelete", async (channel) => {
            await this.logChannelDelete(channel);
        });

        this.login(this.config.token)
            .catch((err) => console.error(err));
    }

    private async memberHasAnyRequiredRole(
        interaction: import("discord.js").ChatInputCommandInteraction,
        requiredRoleIds: string[]
    ): Promise<boolean> {
        if (requiredRoleIds.length === 0) {
            return false;
        }

        const guild = interaction.guild;
        if (!guild) return false;

        try {
            const member = await guild.members.fetch(interaction.user.id);
            return requiredRoleIds.some((roleId) => member.roles.cache.has(roleId));
        } catch (err) {
            Logger.logError("PermissionCheck", err);
            return false;
        }
    }

    private pboUploadAllowedRoleIds(): string[] {
        return [...new Set([...this.config.permissions.zeusRequiredRoleIds, ...this.config.permissions.pboUploadRoleIds])];
    }

    /** Uses the roles sent with the interaction, so it never waits on a member fetch (autocomplete has a 3s budget). */
    private interactionMemberHasAnyRole(
        interaction: import("discord.js").AutocompleteInteraction,
        requiredRoleIds: string[]
    ): boolean {
        const roles = interaction.member?.roles;
        if (!roles) return false;
        return requiredRoleIds.some((roleId) => (Array.isArray(roles) ? roles.includes(roleId) : roles.cache.has(roleId)));
    }

    private truncateContent(content: string, maxLength: number = 1024): string {
        if (!content) return "*No content*";
        if (content.length <= maxLength) return content;
        return content.slice(0, maxLength - 3) + "...";
    }

    private async logMessageEdit(oldMessage: Message | PartialMessage, newMessage: Message | PartialMessage): Promise<void> {
        try {
            if (!newMessage.guild || newMessage.guild.id !== this.config.guildId) return;

            const logsChannel = await this.getLogsChannel();
            if (!logsChannel) return;

            const author = newMessage.author ?? (oldMessage as Message | PartialMessage).author;
            if (!author || author.bot) return;

            let oldContent = oldMessage.content ?? "";
            if (oldMessage.partial) {
                try {
                    const fetched = await oldMessage.fetch();
                    oldContent = fetched.content ?? "";
                } catch {
                    // ignore fetch errors, fall back to empty content
                }
            }

            let newContent = newMessage.content ?? "";
            if (newMessage.partial) {
                try {
                    const fetched = await newMessage.fetch();
                    newContent = fetched.content ?? "";
                } catch {
                    // ignore fetch errors, fall back to empty content
                }
            }

            if (oldContent === newContent) return;

            const channelMention = newMessage.channelId ? `<#${newMessage.channelId}>` : "Unknown channel";

            const embed = new EmbedBuilder()
                .setTitle("Message Edited")
                .setColor(0x3498db)
                .setAuthor({ name: author.tag, iconURL: author.displayAvatarURL() })
                .addFields(
                    { name: "User", value: `${author} (${author.id})`, inline: false },
                    { name: "Channel", value: channelMention, inline: false },
                    { name: "Old message", value: this.truncateContent(oldContent), inline: false },
                    { name: "New message", value: this.truncateContent(newContent), inline: false },
                )
                .setTimestamp();

            if ("url" in newMessage && (newMessage as any).url) {
                embed.setURL((newMessage as any).url);
            }

            await logsChannel.send({ embeds: [embed] });

            Logger.logEvent("MessageEdit", `Message edited by ${author.tag}`, {
                userId: author.id,
                channelId: newMessage.channelId,
                messageId: newMessage.id,
            });
        } catch (err) {
            Logger.logError("MessageEdit", err);
        }
    }

    private async logMessageDelete(message: Message | PartialMessage): Promise<void> {
        try {
            if (!message.guild || message.guild.id !== this.config.guildId) return;

            const logsChannel = await this.getLogsChannel();
            if (!logsChannel) return;

            const author = message.author;
            if (!author || author.bot) return;

            let content = message.content ?? "";
            if (message.partial) {
                try {
                    const fetched = await message.fetch();
                    content = fetched.content ?? "";
                } catch {
                    // ignore fetch errors, fall back to empty content
                }
            }

            const channelMention = message.channelId ? `<#${message.channelId}>` : "Unknown channel";

            const embed = new EmbedBuilder()
                .setTitle("Message Deleted")
                .setColor(0xe74c3c)
                .setAuthor({ name: author.tag, iconURL: author.displayAvatarURL() })
                .addFields(
                    { name: "User", value: `${author} (${author.id})`, inline: false },
                    { name: "Channel", value: channelMention, inline: false },
                    { name: "Content", value: this.truncateContent(content), inline: false },
                )
                .setTimestamp();

            await logsChannel.send({ embeds: [embed] });

            Logger.logEvent("MessageDelete", `Message deleted by ${author.tag}`, {
                userId: author.id,
                channelId: message.channelId,
                messageId: message.id,
            });
        } catch (err) {
            Logger.logError("MessageDelete", err);
        }
    }

    private async logNicknameChange(
        oldMember: import("discord.js").GuildMember | import("discord.js").PartialGuildMember,
        newMember: import("discord.js").GuildMember | import("discord.js").PartialGuildMember
    ): Promise<void> {
        try {
            if (!("guild" in newMember) || newMember.guild.id !== this.config.guildId) return;

            const logsChannel = await this.getLogsChannel();
            if (!logsChannel) return;

            const user = newMember.user ?? oldMember.user;
            if (!user || user.bot) return;

            const oldNickname = oldMember.nickname ?? oldMember.user?.username ?? "None";
            const newNickname = newMember.nickname ?? newMember.user?.username ?? "None";

            if (oldNickname === newNickname) return;

            const embed = new EmbedBuilder()
                .setTitle("Nickname Updated")
                .setColor(0xf1c40f)
                .setAuthor({ name: user.tag, iconURL: user.displayAvatarURL() })
                .addFields(
                    { name: "User", value: `${user} (${user.id})`, inline: false },
                    { name: "Old nickname", value: oldNickname, inline: true },
                    { name: "New nickname", value: newNickname, inline: true },
                )
                .setTimestamp();

            await logsChannel.send({ embeds: [embed] });

            Logger.logEvent("NicknameChange", `Nickname changed for ${user.tag}`, {
                userId: user.id,
                oldNickname,
                newNickname,
            });
        } catch (err) {
            Logger.logError("NicknameChange", err);
        }
    }

    private getChannelTypeName(type: ChannelType | number): string {
        switch (type) {
            case ChannelType.GuildText:
                return "Text";
            case ChannelType.GuildVoice:
                return "Voice";
            case ChannelType.GuildCategory:
                return "Category";
            case ChannelType.GuildAnnouncement:
                return "Announcement";
            case ChannelType.GuildStageVoice:
                return "Stage";
            case ChannelType.GuildForum:
                return "Forum";
            case ChannelType.PublicThread:
            case ChannelType.PrivateThread:
            case ChannelType.AnnouncementThread:
                return "Thread";
            default:
                return "Other";
        }
    }

    private async logChannelCreate(channel: any): Promise<void> {
        try {
            if (!channel || !("guild" in channel) || channel.guild.id !== this.config.guildId) return;

            const logsChannel = await this.getLogsChannel();
            if (!logsChannel) return;

            const typeName = this.getChannelTypeName(channel.type);
            const parentName = channel.parent?.name ?? "None";
            const channelDisplay = typeof channel.toString === "function" ? channel.toString() : `#${channel.name}`;

            const embed = new EmbedBuilder()
                .setTitle("Channel Created")
                .setColor(0x2ecc71)
                .addFields(
                    { name: "Channel", value: `${channelDisplay} (${channel.id})`, inline: false },
                    { name: "Type", value: typeName, inline: true },
                    { name: "Category", value: parentName, inline: true },
                )
                .setTimestamp();

            await logsChannel.send({ embeds: [embed] });

            Logger.logEvent("ChannelCreate", `Channel created: ${channel.name}`, {
                channelId: channel.id,
                type: typeName,
                parent: parentName,
            });
        } catch (err) {
            Logger.logError("ChannelCreate", err);
        }
    }

    private async logChannelDelete(channel: any): Promise<void> {
        try {
            if (!channel || !("guild" in channel) || channel.guild.id !== this.config.guildId) return;

            const logsChannel = await this.getLogsChannel();
            if (!logsChannel) return;

            const typeName = this.getChannelTypeName(channel.type);
            const parentName = channel.parent?.name ?? "None";
            const channelName = channel.name ?? "Unknown";

            const embed = new EmbedBuilder()
                .setTitle("Channel Deleted")
                .setColor(0xe74c3c)
                .addFields(
                    { name: "Channel", value: `${channelName} (${channel.id})`, inline: false },
                    { name: "Type", value: typeName, inline: true },
                    { name: "Category", value: parentName, inline: true },
                )
                .setTimestamp();

            await logsChannel.send({ embeds: [embed] });

            Logger.logEvent("ChannelDelete", `Channel deleted: ${channelName}`, {
                channelId: channel.id,
                type: typeName,
                parent: parentName,
            });
        } catch (err) {
            Logger.logError("ChannelDelete", err);
        }
    }

    private async runInitialization(): Promise<void> {
        console.log("[Bot] Starting initialization...");

        // register commands
        await registerCommands(this.config.token, this.config.clientId, this.config.guildId, this.config);
        await ensureTrainingRequestPanel(this);

        const panelUrl = archeronPanelUrl();
        if (panelUrl) {
            Logger.logEvent("SendPBO", "Archeron panel mission upload configured", { panelUrl, apiKey: "set" });
        } else {
            console.warn("[SendPBO] ARCHERON_PANEL_URL / ARCHERON_API_KEY not set — /sendpbo will reply that upload isn't configured.");
            Logger.logEvent("SendPBO", "Archeron panel mission upload not configured");
        }

        console.log("[Bot] Initialization complete!");
        const everyMin = this.config.roleAutoSyncIntervalMinutes;
        console.log(`[Bot] Setting up automatic role sync (every ${everyMin} minutes)...`);

        this.scheduleRoleSync();
        this.scheduleMainOpPosts();
        this.scheduleSignupPurge(true);
        this.scheduleEloaReturn(true);

        const guild = this.guilds.cache.get(this.config.guildId);
        if (guild) {
            void rehydrateSignupAnnouncementState(guild, this.mainOpSignupStore, this.config).catch((err) => {
                Logger.logError("SignupRehydrate", err);
            });
        }
    }

    private scheduleSignupPurge(runImmediately = false): void {
        if (this.signupPurgeIntervalHandle !== null) {
            clearInterval(this.signupPurgeIntervalHandle);
            this.signupPurgeIntervalHandle = null;
        }
        if (!this.config.features.operationCommandsEnabled) return;

        const runFinalize = () => {
            const guild = this.guilds.cache.get(this.config.guildId);
            void finalizeEndedOpSignups(this.mainOpSignupStore, guild ?? undefined, this.config).catch((err) => {
                Logger.logError("SignupFinalize", err);
            });
        };

        if (runImmediately) {
            runFinalize();
        }
        this.signupPurgeIntervalHandle = setInterval(runFinalize, 60 * 60 * 1000);
    }

    private scheduleEloaReturn(runImmediately = false): void {
        if (this.eloaReturnIntervalHandle !== null) {
            clearInterval(this.eloaReturnIntervalHandle);
            this.eloaReturnIntervalHandle = null;
        }

        const run = () => {
            void sendEloaReturnNotices(this).catch((err) => {
                console.error("[EloaReturn] Failed to check ELOA end dates:", err);
            });
        };

        if (runImmediately) run();
        this.eloaReturnIntervalHandle = setInterval(run, 60 * 60 * 1000);
        console.log("[EloaReturn] Return DMs check hourly, on the Eastern last day of an ELOA.");
    }

    private clearRoleSyncTimers(): void {
        if (this.roleSyncInitialTimeout !== null) {
            clearTimeout(this.roleSyncInitialTimeout);
            this.roleSyncInitialTimeout = null;
        }
        if (this.roleSyncIntervalHandle !== null) {
            clearInterval(this.roleSyncIntervalHandle);
            this.roleSyncIntervalHandle = null;
        }
    }

    private scheduleRoleSync(): void {
        this.clearRoleSyncTimers();
        if (!this.config.features.roleSyncEnabled) {
            console.log("[Bot] Role sync feature disabled. Skipping role sync scheduling.");
            return;
        }
        if (!this.config.features.autoRoleSyncEnabled) {
            console.log("[Bot] Automatic role sync disabled. Manual /forcesync is still available.");
            return;
        }

        const intervalMs = this.config.roleAutoSyncIntervalMinutes * 60 * 1000;

        this.roleSyncInitialTimeout = setTimeout(async () => {
            console.log("[AutoSync] Running initial role sync...");
            await this.runScheduledSync();
        }, 5000);

        this.roleSyncIntervalHandle = setInterval(async () => {
            console.log("[AutoSync] Running scheduled role sync...");
            await this.runScheduledSync();
        }, intervalMs);

        console.log(`[Bot] Automatic role sync scheduled (every ${this.config.roleAutoSyncIntervalMinutes} minutes)`);
    }

    private async processMemberLeaveQueue(): Promise<void> {
        if (this.memberLeaveQueue.length === 0) return;

        console.log(`[MemberLeave] Processing ${this.memberLeaveQueue.length} queued member leave event(s)`);
        Logger.logEvent("MemberLeave", `Processing ${this.memberLeaveQueue.length} queued member leave events`);
        const s2Channel = await this.getS2Channel();
        const targetChannel = s2Channel || (await this.getHelloChannel());
        for (const member of this.memberLeaveQueue) {
            await handleMemberLeave(member, targetChannel);
        }
        this.memberLeaveQueue = [];
    }

    private async runScheduledSync(): Promise<void> {
        if (!this.config.features.roleSyncEnabled || !this.config.features.autoRoleSyncEnabled) {
            return;
        }
        if (this.syncRunning) {
            console.log("[AutoSync] Sync already in progress, skipping scheduled run.");
            return;
        }

        this.syncRunning = true;
        this.isSyncing = true;
        try {
            console.log("[AutoSync] isSyncing flag set to TRUE");
            console.log("[AutoSync] Starting role sync...");
            Logger.logEvent("AutoSync", "Starting scheduled role sync");

            const logsChannel = await this.getLogsChannel();
            const targetChannel = logsChannel || (await this.getHelloChannel());
            await this.syncRoles(targetChannel);

            console.log("[AutoSync] Role sync complete.");
            Logger.logEvent("AutoSync", "Scheduled role sync completed");
        } catch (err) {
            console.error("[AutoSync] Error during scheduled sync:", err);
            Logger.logError("AutoSync", err);
        } finally {
            console.log("[AutoSync] isSyncing flag set to FALSE");
            this.syncRunning = false;
            this.isSyncing = false;
            await this.processMemberLeaveQueue();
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

    async getMainOpChannel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.mainop, 'MainOp');
    }

    async getAnnouncementsChannel(): Promise<TextChannel | null> {
        const id = this.config.channels.announcements.trim() || this.config.channels.mainop.trim();
        return this.getChannelById(id, 'Announcements');
    }

    async getLoaChannel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.loa, 'LOA');
    }

    async getLogsChannel(): Promise<TextChannel | null> {
        return this.getChannelById(this.config.channels.logs, 'Logs');
    }

    private scheduleMainOpPosts(): void {
        this.mainOpScheduleGeneration++;
        const generation = this.mainOpScheduleGeneration;

        if (this.mainOpScheduleTimeout) {
            clearTimeout(this.mainOpScheduleTimeout);
            this.mainOpScheduleTimeout = null;
        }
        if (!this.config.features.operationCommandsEnabled || !this.config.features.scheduledMainOpPostsEnabled) {
            console.log("[MainOpScheduler] Scheduled main op posts are disabled in bot settings.");
            return;
        }

        const scheduleNext = async (): Promise<void> => {
            if (generation !== this.mainOpScheduleGeneration) return;

            try {
                const nextRun = await getNextScheduledMainOpPostTime(new Date(), this.config);
                if (generation !== this.mainOpScheduleGeneration) return;

                if (!nextRun) {
                    console.log("[MainOpScheduler] No upcoming main/campaign op in calendar. Rechecking in 1 hour.");
                    this.mainOpScheduleTimeout = setTimeout(() => {
                        void scheduleNext();
                    }, 60 * 60 * 1000);
                    return;
                }

                const delayMs = Math.max(1000, nextRun.getTime() - Date.now());
                const calendarRecheckMs = 15 * 60 * 1000;
                if (delayMs > calendarRecheckMs) {
                    console.log(
                        `[MainOpScheduler] Next main op post scheduled for ${nextRun.toISOString()} / ${formatEasternDateTime(nextRun)}. Rechecking the calendar in 15 minutes.`,
                    );
                    this.mainOpScheduleTimeout = setTimeout(() => {
                        void scheduleNext();
                    }, calendarRecheckMs);
                    return;
                }
                console.log(
                    `[MainOpScheduler] Next main op post scheduled for ${nextRun.toISOString()} / ${formatEasternDateTime(nextRun)} (${delayMs}ms).`,
                );

                const armTimer = (remainingMs: number): void => {
                    if (generation !== this.mainOpScheduleGeneration) return;

                    const chunkMs = Math.min(Math.max(1000, remainingMs), MAX_SET_TIMEOUT_MS);
                    if (this.mainOpScheduleTimeout) {
                        clearTimeout(this.mainOpScheduleTimeout);
                    }

                    this.mainOpScheduleTimeout = setTimeout(async () => {
                        if (generation !== this.mainOpScheduleGeneration) return;

                        const stillRemaining = nextRun.getTime() - Date.now();
                        if (stillRemaining > 1000) {
                            armTimer(stillRemaining);
                            return;
                        }

                        try {
                            await this.postScheduledMainOp();
                        } catch (err) {
                            console.error("[MainOpScheduler] Scheduled post callback failed:", err);
                            Logger.logError("MainOpScheduler", err);
                        } finally {
                            if (generation === this.mainOpScheduleGeneration) {
                                await scheduleNext();
                            }
                        }
                    }, chunkMs);
                };

                armTimer(delayMs);
            } catch (err) {
                console.error("[MainOpScheduler] Failed to schedule next post:", err);
                Logger.logError("MainOpScheduler", err);
                if (generation === this.mainOpScheduleGeneration) {
                    this.mainOpScheduleTimeout = setTimeout(() => {
                        void scheduleNext();
                    }, 5 * 60 * 1000);
                }
            }
        };

        void scheduleNext();
    }

    private async postScheduledMainOp(): Promise<void> {
        try {
            const due = await listDueScheduledMainOpEvents(new Date(), this.config);
            if (due.length === 0) {
                console.log("[MainOpScheduler] No main/campaign op is due for a signup post.");
                return;
            }

            for (const event of due) {
                const region = resolveOpRegion(event);
                const channelId = announcementsChannelIdForRegion(this.config, region);
                const announcementsChannel = channelId
                    ? await this.getChannelById(channelId, region ? `${region} announcements` : "Announcements")
                    : null;
                if (!announcementsChannel) {
                    console.warn(
                        `[MainOpScheduler] Could not resolve announcements channel for "${event.title}". Skipping this scheduled post.`,
                    );
                    continue;
                }

                const result = await postMainOpToChannel(
                    announcementsChannel,
                    this.mainOpSignupStore,
                    this.config,
                    "schedule",
                    undefined,
                    event,
                );

                const regionLabel = region ? `${region} ` : "";
                if (result.status === "posted") {
                    console.log(
                        `[MainOpScheduler] ${regionLabel}main op signup posted to #${announcementsChannel.name} (${event.title}).`,
                    );
                } else if (result.status === "already_posted") {
                    console.log(
                        `[MainOpScheduler] Signup post already exists for "${event.title}" (${result.messageUrl}).`,
                    );
                } else if (result.status === "no_event") {
                    console.log("[MainOpScheduler] No upcoming main/campaign op to post.");
                }
            }
        } catch (err) {
            console.error("[MainOpScheduler] Failed to post scheduled main op signup:", err);
            Logger.logError("MainOpScheduler", err);
        }
    }

    private async postStartupErrorToHello(err: unknown): Promise<void> {
        const channel = await this.getHelloChannel();
        if (!channel) return;
        try {
            const msg = err instanceof Error ? err.message : String(err);
            const embed = new EmbedBuilder()
                .setTitle("Bot startup failed")
                .setDescription(msg.length > 2000 ? `${msg.slice(0, 1997)}...` : msg)
                .setColor(0xed4245)
                .setTimestamp();
            await channel.send({ embeds: [embed] });
        } catch (sendErr) {
            console.error("Failed to post startup error to hello channel:", sendErr);
        }
    }

    /**
     * BD_GUILD_ID is the configured server. Mapped role ids exist on only one server, so when
     * that id points at a different server the scheduled sync follows the roles instead.
     */
    private async guildForScheduledRoleSync(): Promise<Guild> {
        const configured = await this.guilds.fetch(this.config.guildId);
        const mapped = collectMappedRoleIds(this.config.roleMappings);
        if (mapped.length === 0) return configured;

        const configuredHits = await countMappedRolesOnGuild(configured, mapped);
        if (configuredHits * 2 >= mapped.length) return configured;

        let best: Guild | null = null;
        let bestHits = configuredHits;
        for (const guild of this.guilds.cache.values()) {
            if (guild.id === configured.id) continue;
            const hits = await countMappedRolesOnGuild(guild, mapped);
            if (hits > bestHits) {
                best = guild;
                bestHits = hits;
            }
        }

        if (best && bestHits * 2 >= mapped.length) {
            Logger.logEvent("RoleSync", "Scheduled sync is using the server that has the mapped roles", {
                configuredGuildId: configured.id,
                configuredGuildName: configured.name,
                syncGuildId: best.id,
                syncGuildName: best.name,
                mappedRoles: mapped.length,
                configuredHits,
                syncHits: bestHits,
            });
            return best;
        }

        return configured;
    }

    private async syncRoles(channel: TextChannel | null): Promise<void> {
        try {
            const guild = await this.guildForScheduledRoleSync();
            const roleSync = new RoleSyncService(guild, this.config.roleMappings, this.config.nicknameSync);

            console.log("[RoleSync] Starting role sync...");
            const result = await roleSync.syncAllRoles("full");
            console.log(`[RoleSync] Complete — synced: ${result.synced}, skipped: ${result.skipped}, errors: ${result.errors}`);

            const nickUpdated = result.memberResults.filter((m) => m.nicknameChanged).length;
            const nickFailed = result.memberResults.filter((m) => m.nicknameSyncFailed).length;
            const roleRows = result.memberResults.filter((m) => m.rolesAdded.length > 0 || m.rolesRemoved.length > 0).length;
            Logger.logEvent("AutoSync", "Scheduled member sync finished", {
                guildId: guild.id,
                guildName: guild.name,
                synced: result.synced,
                skipped: result.skipped,
                errors: result.errors,
                nicknameErrors: result.nicknameErrors,
                nickUpdated,
                nickSkippedBlocked: result.memberResults.filter((m) => m.nicknameApplySkipped).length,
                roleRows,
            });

            const worthPosting = result.errors > 0 || nickFailed > 0 || nickUpdated > 0 || roleRows > 0;
            if (channel && worthPosting) {
                await postMemberSyncReport(channel, result, {
                    summaryTitle: "Member sync complete",
                    syncModeLabel: "Mode: roles + nicknames (scheduled)",
                });
            } else if (channel) {
                console.log("[RoleSync] No role, nickname, or error changes. Scheduled report stays in the bot log.");
            }
        } catch (err) {
            console.error("[RoleSync] Failed to run role sync:", err);
            if (channel) {
                const msg = err instanceof Error ? err.message : String(err);
                const errorEmbed = new EmbedBuilder()
                    .setTitle("⚠️ Role Sync Failed")
                    .setDescription(msg.length > 500 ? `${msg.slice(0, 497)}...` : msg)
                    .setColor(0xff0000)
                    .setTimestamp();
                await channel.send({ embeds: [errorEmbed] }).catch(() => {});
            }
        }
    }

}