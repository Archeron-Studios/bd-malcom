import {
    ChannelType,
    ChatInputCommandInteraction,
    EmbedBuilder,
    GuildMember,
    Message,
    MessageFlags,
    OverwriteType,
    PermissionFlagsBits,
    TextChannel,
} from "discord.js";
import type { PartialMessage } from "discord.js";
import type { IBotSettings, IConfig } from "../../interfaces/iConfig.js";
import { ConfigLoader } from "../../classes/ConfigLoader.js";
import { Logger } from "../../classes/Logger.js";

const moderatingUsers = new Set<string>();

function truncateContent(content: string, maxLength: number = 1024): string {
    if (!content) return "*No content*";
    if (content.length <= maxLength) return content;
    return content.slice(0, maxLength - 3) + "...";
}

function isHoneypotChannel(config: IConfig, channelId: string): boolean {
    return config.honeypot.channelIds.includes(channelId);
}

function getExemptRoleIds(config: IConfig): string[] {
    return [...new Set([...config.permissions.mainOpAdminRoleIds, ...config.honeypot.exemptRoleIds])];
}

function memberIsExempt(member: GuildMember, config: IConfig): boolean {
    if (member.guild.ownerId === member.id) return true;
    const exemptRoleIds = getExemptRoleIds(config);
    return exemptRoleIds.some((roleId) => member.roles.cache.has(roleId));
}

async function resolveLogChannel(
    guild: NonNullable<Message["guild"]>,
    config: IConfig,
): Promise<TextChannel | null> {
    const logChannelId = config.honeypot.logChannelId || config.channels.logs;
    if (!logChannelId) return null;
    try {
        const channel = await guild.channels.fetch(logChannelId);
        return channel instanceof TextChannel ? channel : null;
    } catch {
        return null;
    }
}

async function dmHoneypotUser(
    member: GuildMember,
    config: IConfig,
    channelId: string,
    messageId: string,
): Promise<void> {
    if (!config.honeypot.dmUser) return;

    const actionLabel = config.honeypot.action === "ban" ? "banned" : "removed";
    const link = `https://discord.com/channels/${member.guild.id}/${channelId}/${messageId}`;
    const content = [
        `You were ${actionLabel} from **${member.guild.name}** because you posted in a honeypot channel.`,
        `Message: ${link}`,
        "If you believe this was a mistake, contact server staff.",
    ].join("\n\n");

    try {
        await member.send(content);
    } catch {
        // DMs closed or blocked — ignore
    }
}

async function executeHoneypotAction(
    member: GuildMember,
    config: IConfig,
): Promise<"kick" | "ban" | "failed" | "skipped"> {
    if (memberIsExempt(member, config)) {
        return "skipped";
    }

    const deleteMessageSeconds = config.honeypot.deleteMessageSeconds;
    const reason = "Triggered honeypot";

    try {
        if (config.honeypot.action === "ban") {
            await member.ban({ deleteMessageSeconds, reason: `${reason} -> ban` });
            return "ban";
        }

        await member.ban({ deleteMessageSeconds, reason: `${reason} -> softban (kick) 1/2` });
        await new Promise((resolve) => setTimeout(resolve, 250));
        try {
            await member.guild.members.unban(member.id, `${reason} -> softban (kick) 2/2`);
        } catch {
            // User may already be unbanned or ban not yet visible — non-fatal for kick intent
        }
        return "kick";
    } catch (err) {
        Logger.logError("Honeypot", err);
        return "failed";
    }
}

async function logHoneypotTrigger(
    member: GuildMember,
    message: Message | PartialMessage,
    config: IConfig,
    result: "kick" | "ban" | "failed" | "skipped",
): Promise<void> {
    const logsChannel = message.guild ? await resolveLogChannel(message.guild, config) : null;
    if (!logsChannel) return;

    const author = message.author ?? member.user;
    const channelMention = message.channelId ? `<#${message.channelId}>` : "Unknown channel";
    const content = message.content ?? "";
    const actionLabel =
        result === "kick"
            ? "Kicked (softban)"
            : result === "ban"
              ? "Banned"
              : result === "skipped"
                ? "Skipped (exempt)"
                : "Failed";

    const embed = new EmbedBuilder()
        .setTitle("Honeypot Triggered")
        .setColor(result === "failed" ? 0xf39c12 : result === "skipped" ? 0x95a5a6 : 0xe74c3c)
        .setAuthor({ name: author.tag, iconURL: author.displayAvatarURL() })
        .addFields(
            { name: "User", value: `${author} (${author.id})`, inline: false },
            { name: "Channel", value: channelMention, inline: false },
            { name: "Action", value: actionLabel, inline: true },
            { name: "Content", value: truncateContent(content), inline: false },
        )
        .setTimestamp();

    await logsChannel.send({ embeds: [embed] });
    Logger.logEvent("Honeypot", `${author.tag} triggered honeypot -> ${actionLabel}`, {
        userId: author.id,
        channelId: message.channelId,
        messageId: message.id,
    });
}

export async function handleHoneypotMessage(
    message: Message | PartialMessage,
    config: IConfig,
): Promise<void> {
    try {
        if (!config.features.honeypotEnabled) return;
        if (!message.guild || message.guild.id !== config.guildId) return;
        if (!message.channelId || !isHoneypotChannel(config, message.channelId)) return;

        const author = message.author;
        if (!author || author.bot || author.system) return;

        const lockKey = `${message.guild.id}:${author.id}`;
        if (moderatingUsers.has(lockKey)) return;
        moderatingUsers.add(lockKey);

        try {
            let fullMessage = message;
            if (message.partial) {
                try {
                    fullMessage = await message.fetch();
                } catch {
                    return;
                }
            }

            const member = fullMessage.member ?? (await message.guild.members.fetch(author.id).catch(() => null));
            if (!member) return;

            try {
                await fullMessage.delete();
            } catch {
                // Missing permissions or message already gone
            }

            await dmHoneypotUser(member, config, fullMessage.channelId, fullMessage.id);

            const result = await executeHoneypotAction(member, config);
            await logHoneypotTrigger(member, fullMessage, config, result);
        } finally {
            moderatingUsers.delete(lockKey);
        }
    } catch (err) {
        Logger.logError("Honeypot", err);
    }
}

async function memberHasAdminRole(
    interaction: ChatInputCommandInteraction,
    config: IConfig,
): Promise<boolean> {
    if (!interaction.guild) return false;
    try {
        const member = await interaction.guild.members.fetch(interaction.user.id);
        return memberHasAdminRoleFromMember(member, config);
    } catch {
        return false;
    }
}

function memberHasAdminRoleFromMember(member: GuildMember, config: IConfig): boolean {
    if (member.guild.ownerId === member.id) return true;
    return config.permissions.mainOpAdminRoleIds.some((roleId) => member.roles.cache.has(roleId));
}

function readCurrentBotSettings(config: IConfig): IBotSettings {
    if (ConfigLoader.isManaged()) {
        return {
            roleAutoSyncIntervalMinutes: config.roleAutoSyncIntervalMinutes,
            helloChannelId: config.helloChannelId,
            channels: { ...config.channels },
            permissions: {
                mainOpAdminRoleIds: [...config.permissions.mainOpAdminRoleIds],
                zeusRequiredRoleIds: [...config.permissions.zeusRequiredRoleIds],
                pboUploadRoleIds: [...config.permissions.pboUploadRoleIds],
                bdcMemberRoleId: config.permissions.bdcMemberRoleId,
            },
            features: { ...config.features },
            honeypot: {
                ...config.honeypot,
                channelIds: [...config.honeypot.channelIds],
                exemptRoleIds: [...config.honeypot.exemptRoleIds],
            },
            nicknameSync: {
                nicknameTemplate: config.nicknameSync.nicknameTemplate,
                nicknameRankAbbrevOverrides: { ...config.nicknameSync.nicknameRankAbbrevOverrides },
            },
            operations: {
                defaultOpImageUrl: config.operations.defaultOpImageUrl,
                signupAnnouncementPingRoleIds: {
                    main: [...config.operations.signupAnnouncementPingRoleIds.main],
                    fun: [...config.operations.signupAnnouncementPingRoleIds.fun],
                    gamenight: [...config.operations.signupAnnouncementPingRoleIds.gamenight],
                },
                scheduledMainOpPostLeadHours: config.operations.scheduledMainOpPostLeadHours,
            },
        };
    }
    return ConfigLoader.readBotSettingsForAdmin();
}

function persistBotSettings(
    settings: IBotSettings,
    onSaved?: () => void,
): IBotSettings {
    if (ConfigLoader.isManaged()) {
        throw new Error("Use the Archeron panel to change honeypot settings.");
    }
    ConfigLoader.saveBotSettings(settings);
    onSaved?.();
    return settings;
}

async function createHoneypotChannel(
    interaction: ChatInputCommandInteraction,
    config: IConfig,
    channelName: string,
): Promise<TextChannel> {
    const guild = interaction.guild!;
    const me = guild.members.me ?? (await guild.members.fetchMe());

    const channel = await guild.channels.create({
        name: channelName,
        type: ChannelType.GuildText,
        reason: "Honeypot setup",
        permissionOverwrites: [
            {
                id: guild.roles.everyone.id,
                type: OverwriteType.Role,
                allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
                deny: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.AddReactions],
            },
            {
                id: me.id,
                type: OverwriteType.Member,
                allow: [
                    PermissionFlagsBits.ViewChannel,
                    PermissionFlagsBits.SendMessages,
                    PermissionFlagsBits.ManageMessages,
                    PermissionFlagsBits.ReadMessageHistory,
                ],
            },
        ],
    });

    if (!(channel instanceof TextChannel)) {
        throw new Error("Created channel is not a text channel.");
    }

    if (config.honeypot.postWarningMessage) {
        await channel.send(config.honeypot.warningMessage).catch(() => null);
    }

    return channel;
}

export async function handleHoneypotCommand(
    interaction: ChatInputCommandInteraction,
    config: IConfig,
    onConfigSaved?: () => void,
): Promise<void> {
    if (!interaction.guild || interaction.guild.id !== config.guildId) {
        await interaction.reply({
            content: "This command can only be used in the configured guild.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    if (!(await memberHasAdminRole(interaction, config))) {
        await interaction.reply({
            content: "You need a main op admin role to manage the honeypot.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    const subcommand = interaction.options.getSubcommand();

    if (subcommand === "status") {
        const settings = readCurrentBotSettings(config);
        const channelList =
            settings.honeypot.channelIds.length > 0
                ? settings.honeypot.channelIds.map((id) => `<#${id}>`).join(", ")
                : "*None configured*";

        const embed = new EmbedBuilder()
            .setTitle("Honeypot status")
            .setColor(settings.features.honeypotEnabled ? 0x2ecc71 : 0x95a5a6)
            .addFields(
                { name: "Enabled", value: settings.features.honeypotEnabled ? "Yes" : "No", inline: true },
                { name: "Action", value: settings.honeypot.action, inline: true },
                {
                    name: "Channels",
                    value: channelList,
                    inline: false,
                },
                {
                    name: "Log channel",
                    value: settings.honeypot.logChannelId
                        ? `<#${settings.honeypot.logChannelId}>`
                        : settings.channels.logs
                          ? `<#${settings.channels.logs}> (default)`
                          : "*Not set*",
                    inline: false,
                },
            )
            .setTimestamp();

        await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
        return;
    }

    if (subcommand === "enable" || subcommand === "disable") {
        if (ConfigLoader.isManaged()) {
            await interaction.reply({
                content: "Use the Archeron panel to change honeypot settings.",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const settings = readCurrentBotSettings(config);
        settings.features.honeypotEnabled = subcommand === "enable";
        persistBotSettings(settings, onConfigSaved);
        await interaction.reply({
            content: `Honeypot ${subcommand === "enable" ? "enabled" : "disabled"}.`,
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    if (subcommand === "action") {
        if (ConfigLoader.isManaged()) {
            await interaction.reply({
                content: "Use the Archeron panel to change honeypot settings.",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const action = interaction.options.getString("type", true) as "kick" | "ban";
        const settings = readCurrentBotSettings(config);
        settings.honeypot.action = action;
        persistBotSettings(settings, onConfigSaved);
        await interaction.reply({
            content: `Honeypot action set to **${action}**.`,
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    if (subcommand === "setup") {
        if (ConfigLoader.isManaged()) {
            await interaction.reply({
                content: "Use the Archeron panel to change honeypot settings.",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const channelName = interaction.options.getString("name")?.trim() || "honeypot";
        const settings = readCurrentBotSettings(config);

        try {
            const channel = await createHoneypotChannel(interaction, config, channelName);
            if (!settings.honeypot.channelIds.includes(channel.id)) {
                settings.honeypot.channelIds.push(channel.id);
            }
            settings.features.honeypotEnabled = true;
            persistBotSettings(settings, onConfigSaved);

            await interaction.editReply(
                `Created honeypot channel ${channel} and enabled honeypot protection.\n` +
                    "Ensure the bot's role is above member roles so it can remove spammers.",
            );
        } catch (err) {
            Logger.logError("HoneypotSetup", err);
            const msg = err instanceof Error ? err.message : String(err);
            await interaction.editReply(`Failed to set up honeypot: ${msg}`);
        }
        return;
    }

    if (subcommand === "add-channel") {
        const channel = interaction.options.getChannel("channel", true);
        if (channel.type !== ChannelType.GuildText) {
            await interaction.reply({
                content: "Please choose a text channel.",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        if (ConfigLoader.isManaged()) {
            await interaction.reply({
                content: "Use the Archeron panel to change honeypot settings.",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }
        const settings = readCurrentBotSettings(config);
        if (!settings.honeypot.channelIds.includes(channel.id)) {
            settings.honeypot.channelIds.push(channel.id);
        }
        settings.features.honeypotEnabled = true;
        persistBotSettings(settings, onConfigSaved);

        await interaction.reply({
            content: `Added ${channel} as a honeypot channel and enabled protection.`,
            flags: MessageFlags.Ephemeral,
        });
    }
}
