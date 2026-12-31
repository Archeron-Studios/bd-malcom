import { mkdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import { dirname } from "path";
import { dataPath } from "../../lib/paths.js";
// ModalBuilder has to come from this package, same as LabelBuilder.
// discord.js loads the CommonJS build, and its validator rejects the ESM labels.
import { LabelBuilder, ModalBuilder } from "@discordjs/builders";
import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    StringSelectMenuBuilder,
    TextChannel,
    TextInputStyle,
    type ButtonInteraction,
    type Client,
    type ModalSubmitInteraction,
    type StringSelectMenuInteraction,
} from "discord.js";
import { Logger } from "../../classes/Logger.js";
import {
    preferredDateOptions,
    preferredHourOptions,
    preferredMinuteOptions,
    preferredWhenFromChoices,
} from "../../lib/preferredWhen.js";
import {
    deliverTrainingNotice,
    isTrainingKind,
    listTrainableMos,
    resolveS3Channel,
    STAFF_SUBJECTS,
    submitTrainingRequest,
    ticketCenterChannelId,
    TRAINING_KIND_LABELS,
    type TrainingKind,
} from "../../lib/trainingRequests.js";

const OPEN_PREFIX = "training_req_open:";
const MODAL_PREFIX = "training_req_modal:";
const MOS_PAGE_PREFIX = "training_req_mos_page:";
const MOS_SELECT_PREFIX = "training_req_mos_select:";
const PANEL_FOOTER = "training-request-panel";
const MOS_PAGE_SIZE = 25;
const PENDING_MOS_MS = 10 * 60 * 1000;

const pendingMos = new Map<string, { subject: string; expiresAt: number }>();

function panelPath(): string {
    return dataPath("training-request-panel.json");
}

type PanelFile = { messageId?: string; guilds?: Record<string, string> };

function readPanelFile(): PanelFile {
    try {
        const path = panelPath();
        if (!existsSync(path)) return {};
        return JSON.parse(readFileSync(path, "utf8")) as PanelFile;
    } catch {
        return {};
    }
}

function loadPanelMessageId(guildId: string): string | null {
    const parsed = readPanelFile();
    const fromGuild = parsed.guilds?.[guildId];
    if (typeof fromGuild === "string" && fromGuild.trim()) return fromGuild.trim();
    if (typeof parsed.messageId === "string" && parsed.messageId.trim()) return parsed.messageId.trim();
    return null;
}

function savePanelMessageId(guildId: string, messageId: string): void {
    const path = panelPath();
    mkdirSync(dirname(path), { recursive: true });
    const current = readPanelFile();
    const guilds = { ...(current.guilds ?? {}) };
    guilds[guildId] = messageId;
    const payload: PanelFile = { guilds };
    if (typeof current.messageId === "string" && current.messageId.trim()) {
        payload.messageId = current.messageId.trim();
    }
    writeFileSync(path, JSON.stringify(payload, null, 2), "utf8");
}

function panelPayload() {
    const embed = new EmbedBuilder()
        .setTitle("Training Requests")
        .setColor(0xc4a35a)
        .setDescription(
            [
                "Request MOS training, staff training (S1–S5), or unit and personal training (FTXs, skills, and similar).",
                "",
                "Click a button. Only you can see the form. Pick a preferred date and Eastern time from the lists, or leave the date blank. MOS training starts with a list you can page through. The request is saved, and the matching trainer role is pinged in S3-training.",
            ].join("\n"),
        )
        .setFooter({ text: PANEL_FOOTER });

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(`${OPEN_PREFIX}MOS`)
            .setLabel("MOS Training")
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`${OPEN_PREFIX}STAFF`)
            .setLabel("Staff Training")
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(`${OPEN_PREFIX}UNIT`)
            .setLabel("Unit / Personal")
            .setStyle(ButtonStyle.Success),
    );

    return {
        embeds: [embed],
        components: [row],
        allowedMentions: { parse: [] as [] },
    };
}

export async function ensureTrainingRequestPanel(client: Client, guildId?: string): Promise<void> {
    try {
        const channelId = ticketCenterChannelId(guildId);
        if (!channelId) {
            Logger.logEvent("TrainingRequest", "Ticket Center channel is not configured", { guildId: guildId ?? null });
            return;
        }
        const channel = await client.channels.fetch(channelId).catch(() => null);
        if (!(channel instanceof TextChannel)) {
            Logger.logEvent("TrainingRequest", "Ticket Center channel is not a text channel", {
                channelId,
            });
            return;
        }

        const resolvedGuildId = guildId ?? channel.guildId;
        const payload = panelPayload();
        const savedId = loadPanelMessageId(resolvedGuildId);
        const saved = savedId ? await channel.messages.fetch(savedId).catch(() => null) : null;
        const recent = saved
            ? null
            : await channel.messages.fetch({ limit: 30 }).catch(() => null);
        const existing = saved
            ?? recent?.find(
                (message) =>
                    message.author.id === client.user?.id &&
                    message.embeds[0]?.footer?.text === PANEL_FOOTER,
            )
            ?? null;

        if (existing) {
            await existing.edit(payload);
            savePanelMessageId(resolvedGuildId, existing.id);
            return;
        }

        const sent = await channel.send(payload);
        savePanelMessageId(resolvedGuildId, sent.id);
        Logger.logEvent("TrainingRequest", "Posted Ticket Center training form", { messageId: sent.id, guildId: resolvedGuildId });
    } catch (err) {
        Logger.logError("TrainingRequest", err);
    }
}

function requesterName(interaction: ButtonInteraction | ModalSubmitInteraction): string {
    const member = interaction.member;
    if (member && "displayName" in member && typeof member.displayName === "string" && member.displayName.trim()) {
        return member.displayName.trim();
    }
    if (member && "nick" in member && typeof member.nick === "string" && member.nick.trim()) {
        return member.nick.trim();
    }
    return interaction.user.globalName?.trim() || interaction.user.username;
}

function textLabel(options: {
    label: string;
    customId: string;
    style: TextInputStyle;
    required: boolean;
    maxLength: number;
    minLength?: number;
    placeholder?: string;
}) {
    return new LabelBuilder().setLabel(options.label).setTextInputComponent((input) => {
        input
            .setCustomId(options.customId)
            .setStyle(options.style)
            .setRequired(options.required)
            .setMaxLength(options.maxLength);
        if (options.minLength !== undefined) input.setMinLength(options.minLength);
        if (options.placeholder !== undefined) input.setPlaceholder(options.placeholder);
        return input;
    });
}

function selectLabel(options: {
    label: string;
    description?: string;
    customId: string;
    placeholder: string;
    required: boolean;
    choices: Array<{ label: string; value: string; default?: boolean }>;
}) {
    const label = new LabelBuilder().setLabel(options.label);
    if (options.description) label.setDescription(options.description);
    return label.setStringSelectMenuComponent((menu) =>
        menu
            .setCustomId(options.customId)
            .setPlaceholder(options.placeholder)
            .setRequired(options.required)
            .setMinValues(options.required ? 1 : 0)
            .setMaxValues(1)
            .addOptions(options.choices),
    );
}

function whenFields() {
    return [
        selectLabel({
            label: "Preferred date",
            description: "Optional. The next 25 days. Leave this blank if you have no preference.",
            customId: "when_date",
            placeholder: "No preference",
            required: false,
            choices: preferredDateOptions(),
        }),
        selectLabel({
            label: "Hour (Eastern)",
            description: "Used when a date is selected. Starts at 19.",
            customId: "when_hour",
            placeholder: "19",
            required: true,
            choices: preferredHourOptions(),
        }),
        selectLabel({
            label: "Minute",
            description: "Quarter hours. Starts at 00.",
            customId: "when_minute",
            placeholder: "00",
            required: true,
            choices: preferredMinuteOptions(),
        }),
    ];
}

function rememberMos(userId: string, subject: string): void {
    const now = Date.now();
    for (const [key, value] of pendingMos) {
        if (value.expiresAt <= now) pendingMos.delete(key);
    }
    pendingMos.set(userId, { subject, expiresAt: now + PENDING_MOS_MS });
}

function takeMos(userId: string): string | null {
    const entry = pendingMos.get(userId);
    pendingMos.delete(userId);
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return entry.subject;
}

function canonicalMos(names: readonly string[], chosen: string): string | undefined {
    const key = chosen.trim().toLowerCase();
    return names.find((name) => name.toLowerCase() === key || name.slice(0, 100).toLowerCase() === key);
}

async function mosPagePayload(page: number): Promise<{
    content: string;
    components: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[];
} | null> {
    const names = await listTrainableMos();
    if (names.length === 0) return null;
    const pageCount = Math.ceil(names.length / MOS_PAGE_SIZE);
    const index = Math.min(Math.max(page, 0), pageCount - 1);
    const slice = names.slice(index * MOS_PAGE_SIZE, index * MOS_PAGE_SIZE + MOS_PAGE_SIZE);
    const select = new StringSelectMenuBuilder()
        .setCustomId(`${MOS_SELECT_PREFIX}${index}`)
        .setPlaceholder(`MOS ${index * MOS_PAGE_SIZE + 1}–${index * MOS_PAGE_SIZE + slice.length} of ${names.length}`)
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(slice.map((name) => ({ label: name.slice(0, 100), value: name.slice(0, 100) })));
    const rows: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] = [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
    ];
    if (pageCount > 1) {
        rows.push(
            new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                    .setCustomId(`${MOS_PAGE_PREFIX}${index - 1}`)
                    .setLabel("Previous")
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(index === 0),
                new ButtonBuilder()
                    .setCustomId(`${MOS_PAGE_PREFIX}${index + 1}`)
                    .setLabel("Next")
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(index >= pageCount - 1),
            ),
        );
    }
    return {
        content: `Pick an MOS (${index + 1}/${pageCount}). Then add when you want it and what to cover.`,
        components: rows,
    };
}

async function buildModal(kind: TrainingKind): Promise<ModalBuilder> {
    const modal = new ModalBuilder().setCustomId(`${MODAL_PREFIX}${kind}`).setTitle(
        kind === "UNIT" ? "Unit / Personal Training" : `${TRAINING_KIND_LABELS[kind]} Request`,
    );

    const details = textLabel({
        label: "Details",
        customId: "details",
        style: TextInputStyle.Paragraph,
        required: true,
        minLength: 5,
        maxLength: 1000,
        placeholder: "What you want covered, who is coming, and any constraints.",
    });

    if (kind === "STAFF") {
        modal.addLabelComponents(
            selectLabel({
                label: "Staff shop",
                customId: "staff",
                placeholder: "S1 through S5",
                required: true,
                choices: STAFF_SUBJECTS.map((shop) => ({ label: shop.label, value: shop.label })),
            }),
            ...whenFields(),
            details,
        );
        return modal;
    }

    if (kind === "UNIT") {
        modal.addLabelComponents(
            textLabel({
                label: "Training",
                customId: "subject",
                style: TextInputStyle.Short,
                required: true,
                minLength: 2,
                maxLength: 80,
                placeholder: "Night FTX, radio skills, CQB",
            }),
            ...whenFields(),
            details,
        );
        return modal;
    }

    modal.addLabelComponents(...whenFields(), details);
    return modal;
}

type PrivateInteraction = ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction;

function inTicketCenter(interaction: { guild: { id: string } | null; guildId?: string | null; channelId: string | null }): boolean {
    const guildId = interaction.guild?.id ?? interaction.guildId ?? null;
    return Boolean(guildId) && interaction.channelId === ticketCenterChannelId(guildId);
}

async function replyPrivate(interaction: PrivateInteraction, content: string): Promise<void> {
    if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content }).catch(() => undefined);
        return;
    }
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
}

async function showMosPage(interaction: ButtonInteraction, page: number, update: boolean): Promise<void> {
    if (!inTicketCenter(interaction)) {
        await replyPrivate(interaction, "Open this form from Ticket Center.");
        return;
    }
    const payload = await mosPagePayload(page);
    if (!payload) {
        await replyPrivate(interaction, "No MOS options are available right now.");
        return;
    }
    if (update) {
        await interaction.update(payload);
        return;
    }
    await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

export async function handleTrainingRequestButton(interaction: ButtonInteraction): Promise<void> {
    if (interaction.customId.startsWith(MOS_PAGE_PREFIX)) {
        const page = Number(interaction.customId.slice(MOS_PAGE_PREFIX.length));
        if (!Number.isInteger(page) || page < 0) return;
        try {
            await showMosPage(interaction, page, true);
        } catch (err) {
            Logger.logError("TrainingRequest", err);
            await replyPrivate(interaction, publicError(err));
        }
        return;
    }

    if (!interaction.customId.startsWith(OPEN_PREFIX)) return;
    const kind = interaction.customId.slice(OPEN_PREFIX.length);
    if (!isTrainingKind(kind)) return;

    if (!inTicketCenter(interaction)) {
        await replyPrivate(interaction, "Open this form from Ticket Center.");
        return;
    }

    try {
        if (kind === "MOS") {
            await showMosPage(interaction, 0, false);
            return;
        }
        const modal = await buildModal(kind);
        await interaction.showModal(modal);
    } catch (err) {
        Logger.logError("TrainingRequest", err);
        await replyPrivate(interaction, publicError(err));
    }
}

export async function handleTrainingRequestMosSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    if (!interaction.customId.startsWith(MOS_SELECT_PREFIX)) return;
    if (!inTicketCenter(interaction)) {
        await replyPrivate(interaction, "Open this form from Ticket Center.");
        return;
    }
    try {
        const chosen = interaction.values[0] ?? "";
        const canonical = canonicalMos(await listTrainableMos(), chosen);
        if (!canonical) {
            await replyPrivate(interaction, "Pick a MOS from the list.");
            return;
        }
        rememberMos(interaction.user.id, canonical);
        await interaction.showModal(await buildModal("MOS"));
    } catch (err) {
        Logger.logError("TrainingRequest", err);
        await replyPrivate(interaction, publicError(err));
    }
}

function selectValue(interaction: ModalSubmitInteraction, customId: string): string | null {
    try {
        return interaction.fields.getStringSelectValues(customId)[0] ?? null;
    } catch {
        return null;
    }
}

function firstSelect(interaction: ModalSubmitInteraction, customId: string): string {
    const value = interaction.fields.getStringSelectValues(customId)[0];
    if (!value) throw new Error("Choose an option from the list.");
    return value;
}

function resolveSubject(
    interaction: ModalSubmitInteraction,
    kind: TrainingKind,
    mosNames: readonly string[],
): string {
    if (kind === "STAFF") {
        const chosen = firstSelect(interaction, "staff");
        const match = STAFF_SUBJECTS.find(
            (shop) => shop.label === chosen || shop.value.toLowerCase() === chosen.toLowerCase(),
        );
        if (!match) throw new Error("Pick a staff shop from S1 through S5.");
        return match.label;
    }

    if (kind === "UNIT") {
        const subject = interaction.fields.getTextInputValue("subject").trim();
        if (subject.length < 2 || subject.length > 80) {
            throw new Error("Name the FTX, skill, or personal training (2–80 characters).");
        }
        return subject;
    }

    const chosen = takeMos(interaction.user.id);
    if (!chosen) throw new Error("Pick an MOS from the list again. That choice expired.");
    const canonical = canonicalMos(mosNames, chosen);
    if (!canonical) throw new Error("Pick a MOS from the list.");
    return canonical;
}

function publicError(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (/bd_f_training|P2021|does not exist/i.test(msg)) {
        return "Training requests are not set up in the database yet.";
    }
    if (/42501|permission denied/i.test(msg)) {
        return "The bot is not allowed to save training requests in the database yet.";
    }
    if (err instanceof Error && msg.length < 180 && !/prisma|invalid invocation/i.test(msg)) {
        return msg;
    }
    return "Could not submit that request. Try again.";
}

export async function handleTrainingRequestModal(
    interaction: ModalSubmitInteraction,
    client: Client & { getS3Channel(): Promise<TextChannel | null> },
): Promise<void> {
    if (!interaction.customId.startsWith(MODAL_PREFIX)) return;
    const kind = interaction.customId.slice(MODAL_PREFIX.length);
    if (!isTrainingKind(kind)) return;

    if (!inTicketCenter(interaction)) {
        await replyPrivate(interaction, "Open this form from Ticket Center.");
        return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
        const mosNames = kind === "MOS" ? await listTrainableMos() : [];
        const subject = resolveSubject(interaction, kind, mosNames);
        const details = interaction.fields.getTextInputValue("details").trim();
        if (details.length < 5 || details.length > 1000) {
            throw new Error("Add a short description of what you need trained.");
        }
        const preferredWhen = preferredWhenFromChoices(
            selectValue(interaction, "when_date"),
            selectValue(interaction, "when_hour"),
            selectValue(interaction, "when_minute"),
        );

        const submission = await submitTrainingRequest({
            discordId: interaction.user.id,
            fallbackName: requesterName(interaction),
            kind,
            subject,
            preferredWhen,
            details,
        });
        if (submission.action === "deny") throw new Error(submission.message);
        const resent = submission.action === "retry";

        let notified = false;
        try {
            const channel = await resolveS3Channel(client, interaction.guildId ?? undefined);
            if (channel) {
                const delivery = await deliverTrainingNotice(
                    channel,
                    submission.id,
                    submission.action === "created" ? submission.notice : undefined,
                );
                notified = delivery === "sent" || delivery === "duplicate";
            }
        } catch (err) {
            Logger.logError("TrainingRequest", err);
        }

        await interaction.editReply({
            content: notified
                ? resent
                    ? "Your saved request is with trainers in S3-training."
                    : "Request submitted. Trainers have been notified in S3-training."
                : "Request submitted and saved. The S3-training notification could not be sent.",
        });
    } catch (err) {
        Logger.logError("TrainingRequest", err);
        await interaction.editReply({ content: publicError(err) }).catch(() => undefined);
    }
}
