import { randomBytes } from "crypto";
import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    NewsChannel,
    PermissionFlagsBits,
    RoleSelectMenuBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    TextChannel,
    TextInputBuilder,
    TextInputStyle,
} from "discord.js";
import type {
    ButtonInteraction,
    ChatInputCommandInteraction,
    Guild,
    GuildMember,
    Message,
    MessageActionRowComponentBuilder,
    MessageReaction,
    ModalSubmitInteraction,
    PartialMessage,
    PartialMessageReaction,
    PartialUser,
    Role,
    RoleSelectMenuInteraction,
    StringSelectMenuInteraction,
    User,
} from "discord.js";
import type { IConfig } from "../../interfaces/iConfig.js";
import type { ReactionRoleMapping, ReactionRolePanel } from "../../lib/reactionRoles.js";
import {
    REACTION_ROLE_LIMIT,
    deleteReactionRolePanels,
    getReactionRolePanel,
    listReactionRolePanels,
    reactionEmojiKey,
    saveReactionRolePanel,
} from "../../lib/reactionRoles.js";
import { Logger } from "../../classes/Logger.js";

const PANEL_COLOR = 0x8e2f2f;
const DRAFT_TTL_MS = 15 * 60 * 1000;

const BLOCKED_ROLE_PERMISSIONS: Array<[bigint, string]> = [
    [PermissionFlagsBits.Administrator, "Administrator"],
    [PermissionFlagsBits.ManageGuild, "Manage Server"],
    [PermissionFlagsBits.ManageRoles, "Manage Roles"],
    [PermissionFlagsBits.ManageChannels, "Manage Channels"],
    [PermissionFlagsBits.ManageWebhooks, "Manage Webhooks"],
    [PermissionFlagsBits.ManageMessages, "Manage Messages"],
    [PermissionFlagsBits.BanMembers, "Ban Members"],
    [PermissionFlagsBits.KickMembers, "Kick Members"],
    [PermissionFlagsBits.ModerateMembers, "Timeout Members"],
    [PermissionFlagsBits.MentionEveryone, "Mention Everyone"],
];

interface ReactionRoleDraft {
    id: string;
    userId: string;
    guildId: string;
    channelId: string;
    title: string;
    message: string;
    mappings: ReactionRoleMapping[];
    createdAt: number;
}

interface SetupView {
    content: string;
    embeds: EmbedBuilder[];
    components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
}

type SetupInteraction = ButtonInteraction | RoleSelectMenuInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

const drafts = new Map<string, ReactionRoleDraft>();
const posting = new Set<string>();

function clip(value: string, max: number): string {
    const sliced = value.slice(0, max);
    const last = sliced.charCodeAt(sliced.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) return sliced.slice(0, -1);
    return sliced;
}

function plainTitle(title: string): string {
    return title.replace(/[*_`[\]]/g, "").trim() || "Reaction role";
}

function errorText(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    return message.length > 500 ? `${message.slice(0, 497)}...` : message;
}

function discordErrorCode(err: unknown): number | null {
    if (typeof err !== "object" || err === null || !("code" in err)) return null;
    const code = (err as { code: unknown }).code;
    return typeof code === "number" ? code : null;
}

function isUnknownDiscordResource(err: unknown): boolean {
    const code = discordErrorCode(err);
    return code === 10003 || code === 10008;
}

function isDeliverableChannel(channel: unknown): channel is TextChannel | NewsChannel {
    return channel instanceof TextChannel || channel instanceof NewsChannel;
}

function newDraftId(): string {
    let id = randomBytes(4).toString("hex");
    while (drafts.has(id)) id = randomBytes(4).toString("hex");
    return id;
}

function sweepDrafts(): void {
    const now = Date.now();
    for (const [id, draft] of drafts) {
        if (now - draft.createdAt > DRAFT_TTL_MS) drafts.delete(id);
    }
}

function takeDraft(draftId: string, userId: string): ReactionRoleDraft | null {
    const draft = drafts.get(draftId);
    if (!draft || draft.userId !== userId) return null;
    if (Date.now() - draft.createdAt > DRAFT_TTL_MS) {
        drafts.delete(draftId);
        return null;
    }
    return draft;
}

async function isManager(interaction: { guild: Guild | null; user: { id: string } }, config: IConfig): Promise<boolean> {
    const guild = interaction.guild;
    if (!guild) return false;
    if (guild.ownerId === interaction.user.id) return true;
    if (config.permissions.mainOpAdminRoleIds.length === 0) return false;
    try {
        const member = await guild.members.fetch(interaction.user.id);
        return config.permissions.mainOpAdminRoleIds.some((roleId) => member.roles.cache.has(roleId));
    } catch {
        return false;
    }
}

function blockedRoleReason(role: Role, me: GuildMember): string | null {
    if (role.id === role.guild.id) return "You can't assign @everyone.";
    if (role.managed) return `${role.name} is managed by an integration and can't be assigned.`;
    for (const [flag, name] of BLOCKED_ROLE_PERMISSIONS) {
        if (role.permissions.has(flag)) {
            return `${role.name} has the ${name} permission. Pick a role without staff permissions.`;
        }
    }
    if (role.position >= me.roles.highest.position) {
        return `Move the bot's role above ${role.name} so it can assign that role.`;
    }
    return null;
}

function channelProblems(channel: TextChannel | NewsChannel, me: GuildMember): string | null {
    const perms = channel.permissionsFor(me);
    if (!perms?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AddReactions,
        PermissionFlagsBits.ReadMessageHistory,
    ])) {
        return "I need View Channel, Send Messages, Embed Links, Add Reactions, and Read Message History in that channel.";
    }
    if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return "I need the Manage Roles permission to assign reaction roles.";
    }
    return null;
}

function singleGrapheme(value: string): boolean {
    if (typeof Intl.Segmenter !== "function") return Array.from(value).length <= 8;
    let count = 0;
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const _segment of segmenter.segment(value)) {
        count += 1;
        if (count > 1) return false;
    }
    return count === 1;
}

function isUnicodeEmoji(value: string): boolean {
    if (!singleGrapheme(value)) return false;
    return /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3/u.test(value);
}

async function resolveEmoji(raw: string, guild: Guild): Promise<{ emoji: string; display: string } | null> {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const custom = trimmed.match(/^<(a?):([a-zA-Z0-9_]{2,32}):(\d{17,20})>$/);
    if (custom) {
        const name = custom[2];
        const id = custom[3];
        if (!name || !id) return null;
        const animated = custom[1] === "a";
        return { emoji: id, display: `<${animated ? "a" : ""}:${name}:${id}>` };
    }

    if (/^\d{17,20}$/.test(trimmed) || /^:?[a-zA-Z0-9_]{2,32}:?$/.test(trimmed)) {
        await guild.emojis.fetch().catch(() => undefined);
        const named = trimmed.replace(/^:/, "").replace(/:$/, "");
        const found = guild.emojis.cache.get(trimmed) ?? guild.emojis.cache.find((emoji) => emoji.name === named);
        if (!found) return null;
        return { emoji: found.id, display: found.toString() };
    }

    if (!isUnicodeEmoji(trimmed)) return null;
    const emoji = trimmed.replace(/\uFE0F/g, "");
    if (!emoji) return null;
    return { emoji, display: trimmed };
}

function mappingLabel(mapping: ReactionRoleMapping, roleName: string): string {
    const custom = mapping.display.match(/^<a?:([a-zA-Z0-9_]{2,32}):\d+>$/);
    const emoji = custom?.[1] ? `:${custom[1]}:` : mapping.display;
    return clip(`${emoji} ${roleName}`.replace(/\s+/g, " ").trim() || "Reaction", 100);
}

function setupContent(notice?: string): string {
    const steps = [
        "1. Choose a role.",
        "2. Enter one emoji for that role.",
        "3. Repeat, then press Post message.",
        "Run `/reactionrole post` again to create another message.",
    ].join("\n");
    return notice ? `${notice}\n\n${steps}` : steps;
}

function setupView(draft: ReactionRoleDraft, guild: Guild, notice?: string): SetupView {
    const lines = draft.mappings.length === 0
        ? "*None yet*"
        : draft.mappings.map((mapping) => `${mapping.display} → <@&${mapping.roleId}>`).join("\n");
    const embed = new EmbedBuilder()
        .setTitle("Reaction role")
        .setColor(PANEL_COLOR)
        .setDescription([
            `Channel: <#${draft.channelId}>`,
            `Title: ${draft.title}`,
            draft.message ? `Message:\n${draft.message}` : "Message: *none*",
            "",
            `Reactions (${draft.mappings.length}/${REACTION_ROLE_LIMIT})`,
            lines,
        ].join("\n"));

    const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
    if (draft.mappings.length < REACTION_ROLE_LIMIT) {
        components.push(
            new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
                new RoleSelectMenuBuilder()
                    .setCustomId(`rr:role:${draft.id}`)
                    .setPlaceholder("Role granted by the next emoji")
                    .setMinValues(1)
                    .setMaxValues(1),
            ),
        );
    }

    if (draft.mappings.length > 0) {
        const remove = new StringSelectMenuBuilder()
            .setCustomId(`rr:drop:${draft.id}`)
            .setPlaceholder("Remove a reaction")
            .setMinValues(1)
            .setMaxValues(1);
        draft.mappings.forEach((mapping, index) => {
            const roleName = guild.roles.cache.get(mapping.roleId)?.name ?? "deleted role";
            const option = new StringSelectMenuOptionBuilder()
                .setLabel(mappingLabel(mapping, roleName))
                .setValue(String(index))
                .setDescription(clip(roleName.replace(/\s+/g, " ").trim() || "Remove this reaction", 100));
            try {
                option.setEmoji(mapping.display);
            } catch {
                // The label still names the emoji when Discord rejects it as an option icon.
            }
            remove.addOptions(option);
        });
        components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(remove));
    }

    components.push(
        new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId(`rr:post:${draft.id}`)
                .setLabel("Post message")
                .setStyle(ButtonStyle.Success)
                .setDisabled(draft.mappings.length === 0),
            new ButtonBuilder()
                .setCustomId(`rr:cancel:${draft.id}`)
                .setLabel("Cancel")
                .setStyle(ButtonStyle.Secondary),
        ),
    );

    return { content: setupContent(notice), embeds: [embed], components };
}

async function showExpired(interaction: SetupInteraction): Promise<void> {
    const payload = {
        content: "This setup expired. Run `/reactionrole post` again.",
        embeds: [],
        components: [],
    };
    if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload);
        return;
    }
    if (interaction.isModalSubmit()) {
        await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
        return;
    }
    await interaction.update(payload);
}

async function denyPermission(interaction: ChatInputCommandInteraction | SetupInteraction): Promise<void> {
    const payload = { content: "You do not have permission to manage reaction roles.", embeds: [], components: [] };
    if (interaction.deferred || interaction.replied) {
        await interaction.editReply(payload);
        return;
    }
    if (interaction.isModalSubmit() || interaction.isChatInputCommand()) {
        await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
        return;
    }
    await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

function publicDescription(text: string, mappings: ReactionRoleMapping[]): string {
    const lines = mappings.map((mapping) => `${mapping.display}  —  <@&${mapping.roleId}>`).join("\n");
    return text ? `${text}\n\n${lines}` : lines;
}

async function collectReactorIds(reaction: MessageReaction): Promise<string[]> {
    const ids: string[] = [];
    let after = "";
    for (let page = 0; page < 20; page += 1) {
        const batch = after
            ? await reaction.users.fetch({ limit: 100, after })
            : await reaction.users.fetch({ limit: 100 });
        if (batch.size === 0) break;
        for (const [userId, reactor] of batch) {
            if (!reactor.bot) ids.push(userId);
        }
        if (batch.size < 100) break;
        const last = batch.last()?.id;
        if (!last || last === after) break;
        after = last;
    }
    return ids;
}

async function reactionHasUser(reaction: MessageReaction, userId: string): Promise<boolean> {
    if (reaction.users.cache.has(userId)) return true;
    let after = "";
    for (let page = 0; page < 20; page += 1) {
        const batch = after
            ? await reaction.users.fetch({ limit: 100, after })
            : await reaction.users.fetch({ limit: 100 });
        if (batch.has(userId)) return true;
        if (batch.size < 100) return false;
        const last = batch.last()?.id;
        if (!last || last === after) return false;
        after = last;
    }
    return false;
}

async function memberKeepsRole(
    guild: Guild,
    userId: string,
    roleId: string,
    current: Message,
    except: { messageId: string; emoji: string },
): Promise<boolean> {
    let sawError = false;
    for (const panel of listReactionRolePanels(guild.id)) {
        if (!panel.active) continue;
        const mappings = panel.mappings.filter((mapping) => {
            if (mapping.roleId !== roleId) return false;
            return !(panel.messageId === except.messageId && mapping.emoji === except.emoji);
        });
        if (mappings.length === 0) continue;

        let message: Message | null = panel.messageId === current.id ? current : null;
        if (!message) {
            const channel = await guild.channels.fetch(panel.channelId).catch((err: unknown) => {
                if (!isUnknownDiscordResource(err)) sawError = true;
                return null;
            });
            if (!channel?.isTextBased()) continue;
            message = await channel.messages.fetch(panel.messageId).catch((err: unknown) => {
                if (isUnknownDiscordResource(err)) deleteReactionRolePanels([panel.messageId]);
                else sawError = true;
                return null;
            });
        }
        if (!message) continue;

        for (const mapping of mappings) {
            const reaction = message.reactions.cache.find((entry) => reactionEmojiKey(entry.emoji) === mapping.emoji);
            if (!reaction) continue;
            try {
                if (await reactionHasUser(reaction, userId)) return true;
            } catch {
                sawError = true;
            }
        }
    }
    return sawError;
}

/**
 * Drop the saved panel before deleting the Discord message so reaction events
 * from that delete do not strip roles the post failed to finish.
 */
async function rollbackPostedMessage(message: Message, panel: ReactionRolePanel): Promise<void> {
    try {
        const guild = message.guild;
        if (guild) {
            for (const mapping of panel.mappings) {
                const reaction = message.reactions.cache.find((entry) => reactionEmojiKey(entry.emoji) === mapping.emoji);
                if (!reaction) continue;
                const userIds = await collectReactorIds(reaction);
                for (const userId of userIds) {
                    const member = await guild.members.fetch(userId).catch(() => null);
                    if (!member?.roles.cache.has(mapping.roleId)) continue;
                    await member.roles.remove(mapping.roleId, "Reaction role post failed").catch(() => undefined);
                }
            }
        }
    } catch (err) {
        Logger.logError("ReactionRole", err);
    }
    deleteReactionRolePanels([panel.messageId]);
    await message.delete().catch(() => undefined);
}

async function resolveReactionTarget(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
): Promise<{ user: User; message: Message; emojiKey: string } | null> {
    try {
        // The emoji is on the event. Fetching the reaction fails when this user
        // removed the last one, and that is exactly when the role must come off.
        let emojiKey = reactionEmojiKey(reaction.emoji);
        let message = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
        if (!emojiKey && reaction.partial) {
            const fetched = await reaction.fetch();
            emojiKey = reactionEmojiKey(fetched.emoji);
            message = fetched.message.partial ? await fetched.message.fetch() : fetched.message;
        }
        if (!emojiKey) return null;
        const fullUser = user.partial ? await user.fetch() : user;
        return { user: fullUser, message, emojiKey };
    } catch (err) {
        Logger.logError("ReactionRole", err);
        return null;
    }
}

async function applyMappedRole(guild: Guild, userId: string, roleId: string, grant: boolean): Promise<void> {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member || member.user.bot) return;
    if (grant) {
        if (member.roles.cache.has(roleId)) return;
        await member.roles.add(roleId, "Reaction role");
        Logger.logEvent("ReactionRole", "Granted role", { userId, roleId, guildId: guild.id });
        return;
    }
    if (!member.roles.cache.has(roleId)) return;
    await member.roles.remove(roleId, "Reaction role removed");
    Logger.logEvent("ReactionRole", "Removed role", { userId, roleId, guildId: guild.id });
}

export async function handleReactionRoleAdd(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
    config: IConfig,
): Promise<void> {
    const known = getReactionRolePanel(reaction.message.id);
    if (!known?.active || known.guildId !== config.guildId) return;

    try {
        const full = await resolveReactionTarget(reaction, user);
        if (!full || full.user.bot) return;
        const guild = full.message.guild;
        if (!guild || guild.id !== config.guildId) return;

        const panel = getReactionRolePanel(full.message.id);
        if (!panel?.active) return;
        const mapping = panel.mappings.find((entry) => entry.emoji === full.emojiKey);
        if (!mapping) return;

        await applyMappedRole(guild, full.user.id, mapping.roleId, true);
    } catch (err) {
        Logger.logError("ReactionRole", err);
    }
}

export async function handleReactionRoleRemove(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
    config: IConfig,
): Promise<void> {
    const known = getReactionRolePanel(reaction.message.id);
    if (!known?.active || known.guildId !== config.guildId) return;

    try {
        const full = await resolveReactionTarget(reaction, user);
        if (!full || full.user.bot) return;
        const guild = full.message.guild;
        if (!guild || guild.id !== config.guildId) return;

        const panel = getReactionRolePanel(full.message.id);
        if (!panel?.active) return;
        const mapping = panel.mappings.find((entry) => entry.emoji === full.emojiKey);
        if (!mapping) return;

        const keep = await memberKeepsRole(guild, full.user.id, mapping.roleId, full.message, {
            messageId: full.message.id,
            emoji: full.emojiKey,
        });
        if (keep) return;
        await applyMappedRole(guild, full.user.id, mapping.roleId, false);
    } catch (err) {
        Logger.logError("ReactionRole", err);
    }
}

export async function handleReactionRoleEmojiCleared(reaction: MessageReaction | PartialMessageReaction): Promise<void> {
    try {
        const panel = getReactionRolePanel(reaction.message.id);
        if (!panel?.active) return;
        const key = reactionEmojiKey(reaction.emoji);
        const mapping = key ? panel.mappings.find((entry) => entry.emoji === key) : undefined;
        if (!mapping) return;
        const message = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
        await message.react(mapping.display);
    } catch (err) {
        Logger.logError("ReactionRole", err);
    }
}

export async function handleReactionRoleClearAll(message: Message | PartialMessage): Promise<void> {
    try {
        const panel = getReactionRolePanel(message.id);
        if (!panel?.active) return;
        const full = message.partial ? await message.fetch() : message;
        for (const mapping of panel.mappings) {
            await full.react(mapping.display);
        }
    } catch (err) {
        Logger.logError("ReactionRole", err);
    }
}

function parseMessageRef(raw: string): { guildId?: string; channelId?: string; messageId: string } | null {
    const trimmed = raw.trim();
    const link = trimmed.match(/channels\/(\d+)\/(\d+)\/(\d+)/);
    if (link) {
        const guildId = link[1];
        const channelId = link[2];
        const messageId = link[3];
        if (!guildId || !channelId || !messageId) return null;
        return { guildId, channelId, messageId };
    }
    if (/^\d{17,20}$/.test(trimmed)) return { messageId: trimmed };
    return null;
}

async function pruneMissingPanels(guild: Guild): Promise<number> {
    const missing: string[] = [];
    for (const panel of listReactionRolePanels(guild.id)) {
        const channel = await guild.channels.fetch(panel.channelId).catch((err: unknown) => {
            if (isUnknownDiscordResource(err)) missing.push(panel.messageId);
            return null;
        });
        if (!channel) continue;
        if (!channel.isTextBased()) {
            missing.push(panel.messageId);
            continue;
        }
        await channel.messages.fetch(panel.messageId).catch((err: unknown) => {
            if (isUnknownDiscordResource(err)) missing.push(panel.messageId);
            return null;
        });
    }
    return deleteReactionRolePanels(missing);
}

async function handlePost(interaction: ButtonInteraction, draft: ReactionRoleDraft, config: IConfig): Promise<void> {
    if (posting.has(draft.id)) {
        await interaction.deferUpdate().catch(() => undefined);
        return;
    }
    posting.add(draft.id);
    try {
        await interaction.deferUpdate();
        const guild = interaction.guild;
        if (!guild) return;
        if (!(await isManager(interaction, config))) {
            await denyPermission(interaction);
            return;
        }
        if (draft.mappings.length === 0) {
            await interaction.editReply(setupView(draft, guild, "Add at least one reaction before posting."));
            return;
        }

        const me = guild.members.me ?? await guild.members.fetchMe();
        const channel = await guild.channels.fetch(draft.channelId);
        if (!isDeliverableChannel(channel)) {
            await interaction.editReply(setupView(draft, guild, "That channel is no longer a text channel."));
            return;
        }
        const channelProblem = channelProblems(channel, me);
        if (channelProblem) {
            await interaction.editReply(setupView(draft, guild, channelProblem));
            return;
        }

        const mappings = draft.mappings.map((mapping) => ({ ...mapping }));
        for (const mapping of mappings) {
            const role = await guild.roles.fetch(mapping.roleId).catch(() => null);
            if (!role) {
                await interaction.editReply(setupView(draft, guild, "A selected role no longer exists. Remove it and choose another."));
                return;
            }
            const roleProblem = blockedRoleReason(role, me);
            if (roleProblem) {
                await interaction.editReply(setupView(draft, guild, roleProblem));
                return;
            }
        }

        const description = publicDescription(draft.message, mappings);
        if (description.length > 4096) {
            await interaction.editReply(setupView(
                draft,
                guild,
                "That message is too long once the reactions are listed. Shorten the message and try again.",
            ));
            return;
        }

        const sent = await channel.send({
            embeds: [
                new EmbedBuilder()
                    .setTitle(draft.title)
                    .setColor(PANEL_COLOR)
                    .setDescription(description)
                    .setFooter({ text: "React to receive a role. Remove your reaction to remove it." }),
            ],
            allowedMentions: { parse: [] },
        });

        const panel: ReactionRolePanel = {
            guildId: guild.id,
            channelId: channel.id,
            messageId: sent.id,
            title: draft.title,
            mappings,
            active: true,
        };
        try {
            saveReactionRolePanel(panel);
        } catch (err) {
            await sent.delete().catch(() => undefined);
            throw err;
        }

        let currentEmoji = mappings[0]?.display ?? "that emoji";
        try {
            for (const mapping of mappings) {
                currentEmoji = mapping.display;
                await sent.react(mapping.display);
            }
        } catch (err) {
            Logger.logError("ReactionRole", err);
            await rollbackPostedMessage(sent, panel);
            await interaction.editReply(setupView(
                draft,
                guild,
                `Couldn't add ${currentEmoji} as a reaction. Use a standard emoji or a custom emoji from this server.`,
            ));
            return;
        }

        drafts.delete(draft.id);
        Logger.logEvent("ReactionRole", "Posted reaction role message", {
            guildId: guild.id,
            channelId: channel.id,
            messageId: sent.id,
            reactions: mappings.length,
            userId: interaction.user.id,
        });
        await interaction.editReply({
            content: [
                `Posted in <#${channel.id}>.`,
                sent.url,
                "Members get a role when they react and lose it when they remove that reaction.",
                "Run `/reactionrole post` again to create another one.",
            ].join("\n"),
            embeds: [],
            components: [],
        });
    } catch (err) {
        Logger.logError("ReactionRole", err);
        if (interaction.deferred || interaction.replied) {
            if (!drafts.has(draft.id)) {
                await interaction.editReply({
                    content: "The reaction-role message was posted, but I couldn't update this confirmation. Check the channel.",
                    embeds: [],
                    components: [],
                }).catch(() => undefined);
                return;
            }
            const guild = interaction.guild;
            if (guild) {
                await interaction.editReply(setupView(draft, guild, errorText(err))).catch(() => undefined);
                return;
            }
        }
        throw err;
    } finally {
        posting.delete(draft.id);
    }
}

async function handleCancel(interaction: ButtonInteraction, draft: ReactionRoleDraft): Promise<void> {
    if (posting.has(draft.id)) {
        await interaction.reply({
            content: "This message is posting right now.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    drafts.delete(draft.id);
    await interaction.update({
        content: "Reaction role cancelled. Nothing was posted.",
        embeds: [],
        components: [],
    });
}

async function handleRolePick(interaction: RoleSelectMenuInteraction, draft: ReactionRoleDraft): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;
    if (posting.has(draft.id)) {
        await interaction.reply({ content: "This message is posting right now.", flags: MessageFlags.Ephemeral });
        return;
    }
    if (draft.mappings.length >= REACTION_ROLE_LIMIT) {
        await interaction.update(setupView(draft, guild, `A message can have ${REACTION_ROLE_LIMIT} reactions.`));
        return;
    }

    const roleId = interaction.values[0];
    if (!roleId) {
        await interaction.update(setupView(draft, guild, "Choose a role."));
        return;
    }
    const role = guild.roles.cache.get(roleId) ?? await guild.roles.fetch(roleId).catch(() => null);
    if (!role) {
        await interaction.update(setupView(draft, guild, "That role no longer exists."));
        return;
    }
    const me = guild.members.me ?? await guild.members.fetchMe();
    const roleProblem = blockedRoleReason(role, me);
    if (roleProblem) {
        await interaction.update(setupView(draft, guild, roleProblem));
        return;
    }
    if (draft.mappings.some((mapping) => mapping.roleId === role.id)) {
        await interaction.update(setupView(draft, guild, `${role.name} is already on this message.`));
        return;
    }

    const modal = new ModalBuilder()
        .setCustomId(`rr:emoji:${draft.id}:${role.id}`)
        .setTitle(clip(`Emoji for ${role.name}`, 45))
        .addComponents(
            new ActionRowBuilder<TextInputBuilder>().addComponents(
                new TextInputBuilder()
                    .setCustomId("emoji")
                    .setLabel("Emoji")
                    .setPlaceholder("Paste an emoji, or a custom emoji name")
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true)
                    .setMinLength(1)
                    .setMaxLength(64),
            ),
        );
    await interaction.showModal(modal);
}

async function handleEmojiModal(interaction: ModalSubmitInteraction, config: IConfig): Promise<void> {
    const rest = interaction.customId.slice("rr:emoji:".length);
    const splitAt = rest.indexOf(":");
    const draftId = splitAt === -1 ? "" : rest.slice(0, splitAt);
    const roleId = splitAt === -1 ? "" : rest.slice(splitAt + 1);
    const guild = interaction.guild;
    if (!guild || guild.id !== config.guildId || !draftId || !/^\d{17,20}$/.test(roleId)) {
        await interaction.reply({
            content: "This setup expired. Run `/reactionrole post` again.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    const draft = takeDraft(draftId, interaction.user.id);
    if (!draft) {
        await showExpired(interaction);
        return;
    }
    if (posting.has(draft.id)) {
        await interaction.reply({ content: "This message is posting right now.", flags: MessageFlags.Ephemeral });
        return;
    }

    const resolved = await resolveEmoji(interaction.fields.getTextInputValue("emoji"), guild);
    if (!resolved) {
        await interaction.reply({
            content: "Enter a single emoji. Custom emojis must be from this server. You can paste one, or type its name.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    if (draft.mappings.some((mapping) => mapping.emoji === resolved.emoji)) {
        await interaction.reply({
            content: "That emoji is already used on this message.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    if (draft.mappings.some((mapping) => mapping.roleId === roleId)) {
        await interaction.reply({
            content: "That role is already on this message.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    if (draft.mappings.length >= REACTION_ROLE_LIMIT) {
        await interaction.reply({
            content: `A message can have ${REACTION_ROLE_LIMIT} reactions. Remove one or post this message.`,
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    draft.mappings.push({ emoji: resolved.emoji, display: resolved.display, roleId });
    const view = setupView(draft, guild, `Added ${resolved.display} for <@&${roleId}>.`);
    if (interaction.isFromMessage()) {
        await interaction.update(view);
        return;
    }
    await interaction.reply({ content: view.content, embeds: view.embeds, flags: MessageFlags.Ephemeral });
}

async function handleDrop(interaction: StringSelectMenuInteraction, draft: ReactionRoleDraft): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;
    if (posting.has(draft.id)) {
        await interaction.reply({ content: "This message is posting right now.", flags: MessageFlags.Ephemeral });
        return;
    }
    const index = Number(interaction.values[0]);
    const removed = draft.mappings[index];
    if (!Number.isInteger(index) || !removed) {
        await interaction.update(setupView(draft, guild, "That reaction is no longer on the list."));
        return;
    }
    draft.mappings.splice(index, 1);
    await interaction.update(setupView(draft, guild, `Removed ${removed.display}.`));
}

export async function handleReactionRoleInteraction(interaction: SetupInteraction, config: IConfig): Promise<void> {
    try {
        if (!interaction.guild || interaction.guild.id !== config.guildId) {
            await interaction.reply({
                content: "This command can only be used in the configured server.",
                flags: MessageFlags.Ephemeral,
            }).catch(() => undefined);
            return;
        }

        if (interaction.isModalSubmit()) {
            if (!interaction.customId.startsWith("rr:emoji:")) return;
            await handleEmojiModal(interaction, config);
            return;
        }

        const prefix = interaction.isRoleSelectMenu()
            ? "rr:role:"
            : interaction.isStringSelectMenu()
                ? "rr:drop:"
                : interaction.customId.startsWith("rr:post:")
                    ? "rr:post:"
                    : interaction.customId.startsWith("rr:cancel:")
                        ? "rr:cancel:"
                        : "";
        if (!prefix) return;
        const draft = takeDraft(interaction.customId.slice(prefix.length), interaction.user.id);
        if (!draft) {
            await showExpired(interaction);
            return;
        }

        if (interaction.isRoleSelectMenu()) {
            await handleRolePick(interaction, draft);
            return;
        }
        if (interaction.isStringSelectMenu()) {
            await handleDrop(interaction, draft);
            return;
        }
        if (interaction.customId.startsWith("rr:post:")) {
            await handlePost(interaction, draft, config);
            return;
        }
        if (interaction.customId.startsWith("rr:cancel:")) {
            await handleCancel(interaction, draft);
        }
    } catch (err) {
        Logger.logError("ReactionRole", err);
        const content = `Something went wrong while updating that reaction role. ${errorText(err)}`;
        if (interaction.deferred || interaction.replied) {
            await interaction.editReply({ content, embeds: [], components: [] }).catch(() => undefined);
            return;
        }
        await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
    }
}

export async function handleReactionRoleCommand(interaction: ChatInputCommandInteraction, config: IConfig): Promise<void> {
    if (!interaction.guild || interaction.guild.id !== config.guildId) {
        await interaction.reply({
            content: "This command can only be used in the configured server.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    if (!(await isManager(interaction, config))) {
        await denyPermission(interaction);
        return;
    }

    const subcommand = interaction.options.getSubcommand();
    if (subcommand === "list") {
        await handleList(interaction);
        return;
    }
    if (subcommand === "remove") {
        await handleRemove(interaction);
        return;
    }
    if (subcommand === "post") {
        await handleCreate(interaction);
    }
}

async function handleCreate(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;

    const selected = interaction.options.getChannel("channel", true);
    if (selected.type !== ChannelType.GuildText && selected.type !== ChannelType.GuildAnnouncement) {
        await interaction.reply({
            content: "Choose a text or announcement channel.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }

    const title = (interaction.options.getString("title", true) ?? "").replace(/\s+/g, " ").trim();
    if (!title) {
        await interaction.reply({ content: "Give the message a title.", flags: MessageFlags.Ephemeral });
        return;
    }
    const message = (interaction.options.getString("message") ?? "").trim();

    const channel = await guild.channels.fetch(selected.id);
    if (!isDeliverableChannel(channel)) {
        await interaction.reply({
            content: "Choose a text or announcement channel.",
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    const me = guild.members.me ?? await guild.members.fetchMe();
    const channelProblem = channelProblems(channel, me);
    if (channelProblem) {
        await interaction.reply({ content: channelProblem, flags: MessageFlags.Ephemeral });
        return;
    }

    sweepDrafts();
    for (const [id, existing] of drafts) {
        if (existing.userId === interaction.user.id) drafts.delete(id);
    }

    const draft: ReactionRoleDraft = {
        id: newDraftId(),
        userId: interaction.user.id,
        guildId: guild.id,
        channelId: channel.id,
        title: clip(title, 256),
        message: clip(message, 2000),
        mappings: [],
        createdAt: Date.now(),
    };
    drafts.set(draft.id, draft);
    await interaction.reply({ ...setupView(draft, guild), flags: MessageFlags.Ephemeral });
}

async function handleList(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const removed = await pruneMissingPanels(guild);
    const panels = listReactionRolePanels(guild.id);
    if (panels.length === 0) {
        const extra = removed > 0 ? ` Removed ${removed} that no longer exist.` : "";
        await interaction.editReply(`No reaction-role messages yet. Use \`/reactionrole post\` to create one.${extra}`);
        return;
    }

    const body = panels.map((panel, index) => {
        const link = `https://discord.com/channels/${panel.guildId}/${panel.channelId}/${panel.messageId}`;
        const reactions = panel.mappings.map((mapping) => `${mapping.display} <@&${mapping.roleId}>`).join(", ");
        return `**${index + 1}.** ${plainTitle(panel.title)} — [open](${link}) in <#${panel.channelId}>\n${reactions}`;
    }).join("\n\n");
    const trimmed = body.length > 3900 ? `${body.slice(0, 3900)}\n…` : body;
    const removedNote = removed > 0 ? `\n\nRemoved ${removed} that no longer exist.` : "";

    await interaction.editReply({
        embeds: [
            new EmbedBuilder()
                .setTitle(`Reaction roles (${panels.length})`)
                .setColor(PANEL_COLOR)
                .setDescription(`${trimmed}${removedNote}`)
                .setFooter({ text: "Use /reactionrole remove with a message link to stop one." }),
        ],
    });
}

async function handleRemove(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild;
    if (!guild) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const raw = interaction.options.getString("message", true);
    const ref = parseMessageRef(raw);
    if (!ref) {
        await interaction.editReply("Paste a message link, or the message ID from `/reactionrole list`.");
        return;
    }
    if (ref.guildId && ref.guildId !== guild.id) {
        await interaction.editReply("That message is from a different server.");
        return;
    }

    const panel = listReactionRolePanels(guild.id).find((entry) => {
        if (entry.messageId !== ref.messageId) return false;
        return !ref.channelId || entry.channelId === ref.channelId;
    });
    if (!panel) {
        await interaction.editReply("That message is not a reaction-role message. Use `/reactionrole list` to see them.");
        return;
    }

    const deleteMessage = interaction.options.getBoolean("delete_message") ?? true;
    deleteReactionRolePanels([panel.messageId]);

    if (deleteMessage) {
        const channel = await guild.channels.fetch(panel.channelId).catch(() => null);
        if (channel?.isTextBased()) {
            const message = await channel.messages.fetch(panel.messageId).catch(() => null);
            await message?.delete().catch(() => undefined);
        }
    }

    Logger.logEvent("ReactionRole", "Removed reaction role message", {
        guildId: guild.id,
        channelId: panel.channelId,
        messageId: panel.messageId,
        deleted: deleteMessage,
        userId: interaction.user.id,
    });

    await interaction.editReply(
        deleteMessage
            ? "Removed that reaction-role message. Roles already given stay on members."
            : "That message will no longer give or remove roles. The Discord message is still there, and roles already given stay on members.",
    );
}
