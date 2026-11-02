import { mkdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import { dirname, resolve } from "path";
import { LabelBuilder } from "@discordjs/builders";
import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    TextChannel,
    TextInputStyle,
    type ButtonInteraction,
    type Client,
    type ModalSubmitInteraction,
} from "discord.js";
import { Logger } from "../../classes/Logger.js";
import {
    findSiteUser,
    insertTrainingRequest,
    isTrainingKind,
    listTrainableMos,
    postTrainingRequestNotice,
    resolveS3Channel,
    STAFF_SUBJECTS,
    TICKET_CENTER_CHANNEL_ID,
    TRAINING_KIND_LABELS,
    type TrainingKind,
} from "../../lib/trainingRequests.js";

const OPEN_PREFIX = "training_req_open:";
const MODAL_PREFIX = "training_req_modal:";
const PANEL_FOOTER = "training-request-panel";
const MORE = "__more__";
const ABOVE = "__above__";

function panelPath(): string {
    return resolve(process.cwd(), "data", "training-request-panel.json");
}

function loadPanelMessageId(): string | null {
    try {
        const path = panelPath();
        if (!existsSync(path)) return null;
        const parsed = JSON.parse(readFileSync(path, "utf8")) as { messageId?: unknown };
        return typeof parsed.messageId === "string" && parsed.messageId.trim() ? parsed.messageId.trim() : null;
    } catch {
        return null;
    }
}

function savePanelMessageId(messageId: string): void {
    const path = panelPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ messageId }, null, 2), "utf8");
}

function panelPayload() {
    const embed = new EmbedBuilder()
        .setTitle("Training Requests")
        .setColor(0xc4a35a)
        .setDescription(
            [
                "Request MOS training, staff training (S1–S5), or unit and personal training (FTXs, skills, and similar).",
                "",
                "Click a button to open the form. Only you can see it. The request is saved, and the matching trainer role is pinged in S3-training.",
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

export async function ensureTrainingRequestPanel(client: Client): Promise<void> {
    try {
        const channel = await client.channels.fetch(TICKET_CENTER_CHANNEL_ID).catch(() => null);
        if (!(channel instanceof TextChannel)) {
            Logger.logEvent("TrainingRequest", "Ticket Center channel is not a text channel", {
                channelId: TICKET_CENTER_CHANNEL_ID,
            });
            return;
        }

        const payload = panelPayload();
        const savedId = loadPanelMessageId();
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
            savePanelMessageId(existing.id);
            return;
        }

        const sent = await channel.send(payload);
        savePanelMessageId(sent.id);
        Logger.logEvent("TrainingRequest", "Posted Ticket Center training form", { messageId: sent.id });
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

function selectLabel(
    label: string,
    customId: string,
    placeholder: string,
    options: Array<{ label: string; value: string }>,
) {
    return new LabelBuilder().setLabel(label).setStringSelectMenuComponent((menu) =>
        menu
            .setCustomId(customId)
            .setPlaceholder(placeholder)
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(options),
    );
}

function mosSelects(names: string[]) {
    const asOption = (name: string) => ({ label: name.slice(0, 100), value: name.slice(0, 100) });
    if (names.length <= 25) {
        return { primary: names.map(asOption) };
    }
    return {
        primary: [
            ...names.slice(0, 24).map(asOption),
            { label: "More MOS in the next list", value: MORE },
        ],
        extra: [
            { label: "Use the first list", value: ABOVE },
            ...names.slice(24, 48).map(asOption),
        ],
    };
}

async function buildModal(kind: TrainingKind): Promise<ModalBuilder> {
    const modal = new ModalBuilder().setCustomId(`${MODAL_PREFIX}${kind}`).setTitle(
        kind === "UNIT" ? "Unit / Personal Training" : `${TRAINING_KIND_LABELS[kind]} Request`,
    );

    const preferred = textLabel({
        label: "Preferred date or time",
        customId: "preferred",
        style: TextInputStyle.Short,
        required: false,
        maxLength: 80,
        placeholder: "Saturday 19:00 EST",
    });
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
            selectLabel(
                "Staff shop",
                "staff",
                "S1 through S5",
                STAFF_SUBJECTS.map((shop) => ({ label: shop.label, value: shop.label })),
            ),
            preferred,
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
            preferred,
            details,
        );
        return modal;
    }

    const names = await listTrainableMos();
    if (names.length === 0) {
        throw new Error("No MOS options are available right now.");
    }
    const selects = mosSelects(names);
    const labels = [
        selectLabel("MOS", "mos", "Select an MOS", selects.primary),
        preferred,
        details,
    ];
    if (selects.extra) {
        labels.splice(1, 0, selectLabel("More MOS", "mos_more", "Only if you picked More above", selects.extra));
    }
    modal.addLabelComponents(...labels);
    return modal;
}

async function replyPrivate(interaction: ButtonInteraction | ModalSubmitInteraction, content: string): Promise<void> {
    if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content }).catch(() => undefined);
        return;
    }
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
}

export async function handleTrainingRequestButton(interaction: ButtonInteraction): Promise<void> {
    if (!interaction.customId.startsWith(OPEN_PREFIX)) return;
    const kind = interaction.customId.slice(OPEN_PREFIX.length);
    if (!isTrainingKind(kind)) return;

    if (!interaction.guild || interaction.channelId !== TICKET_CENTER_CHANNEL_ID) {
        await replyPrivate(interaction, "Open this form from Ticket Center.");
        return;
    }

    try {
        const modal = await buildModal(kind);
        await interaction.showModal(modal);
    } catch (err) {
        Logger.logError("TrainingRequest", err);
        await replyPrivate(interaction, publicError(err));
    }
}

function firstSelect(interaction: ModalSubmitInteraction, customId: string): string {
    const value = interaction.fields.getStringSelectValues(customId)[0];
    if (!value) throw new Error("Choose an option from the list.");
    return value;
}

function optionalSelect(interaction: ModalSubmitInteraction, customId: string): string | null {
    try {
        return interaction.fields.getStringSelectValues(customId)[0] ?? null;
    } catch {
        return null;
    }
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

    const primary = firstSelect(interaction, "mos");
    const extra = optionalSelect(interaction, "mos_more");
    const chosen = extra && extra !== ABOVE ? extra : primary;
    if (chosen === MORE) throw new Error("Pick an MOS from the second list.");
    const canonical = mosNames.find((name) => name.toLowerCase() === chosen.toLowerCase());
    if (!canonical) throw new Error("Pick a MOS from the list.");
    return canonical;
}

function publicError(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (/bd_f_training|P2021|does not exist/i.test(msg)) {
        return "Training requests are not set up in the database yet.";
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

    if (!interaction.guild || interaction.channelId !== TICKET_CENTER_CHANNEL_ID) {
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
        const preferredRaw = interaction.fields.getTextInputValue("preferred").trim();
        if (preferredRaw.length > 80) {
            throw new Error("Keep the preferred time under 80 characters.");
        }

        const linked = await findSiteUser(interaction.user.id);
        const playerName = linked?.playerName?.trim() || requesterName(interaction);
        const created = await insertTrainingRequest({
            userId: linked?.id ?? null,
            discordId: interaction.user.id,
            playerName,
            kind,
            subject,
            preferredWhen: preferredRaw || null,
            details,
        });

        let notified = false;
        try {
            const channel = await resolveS3Channel(client);
            if (channel) {
                await postTrainingRequestNotice(channel, {
                    id: created.id,
                    kind,
                    subject,
                    playerName,
                    discordId: interaction.user.id,
                    preferredWhen: preferredRaw || null,
                    details,
                    source: "DISCORD",
                });
                notified = true;
            }
        } catch (err) {
            Logger.logError("TrainingRequest", err);
        }

        await interaction.editReply({
            content: notified
                ? "Request submitted. Trainers have been notified in S3-training."
                : "Request submitted and saved. The S3-training notification could not be sent.",
        });
    } catch (err) {
        Logger.logError("TrainingRequest", err);
        await interaction.editReply({ content: publicError(err) }).catch(() => undefined);
    }
}
