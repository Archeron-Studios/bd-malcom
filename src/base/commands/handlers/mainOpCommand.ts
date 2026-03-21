import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChatInputCommandInteraction, EmbedBuilder, ButtonInteraction, Guild, Message, MessageFlags, TextChannel } from "discord.js";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import prisma from "../../classes/Database.js";
import { Logger } from "../../classes/Logger.js";

type SignupStore = Map<string, Set<string>>;
type SignupExpiryStore = Map<string, number>;
type PostContextStore = Map<string, SignupPostContext>;

interface SquadMappingConfig {
    squadOrder: string[];
    assignmentToSquad: Record<string, string>;
    squadEmoji: Record<string, string>;
}

const MAINOP_SIGNUP_BUTTON_ID = "mainop_signup";
const MAINOP_SIGNUP_DURATION_MS = 12 * 60 * 60 * 1000;
const mainOpSignupExpiryStore: SignupExpiryStore = new Map<string, number>();
const mainOpSignupTimeoutStore: Map<string, NodeJS.Timeout> = new Map<string, NodeJS.Timeout>();
const signupPostContextStore: PostContextStore = new Map<string, SignupPostContext>();

interface SignupPostContext {
    title: string;
    description: string;
    timeFieldValue: string;
    color: number;
}

function loadSquadMappings(): SquadMappingConfig {
    try {
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const filePath = path.resolve(__dirname, "../../../../data/mainOpSquadMappings.json");
        const raw = fs.readFileSync(filePath, "utf-8");
        const parsed = JSON.parse(raw) as SquadMappingConfig;

        return {
            squadOrder: parsed.squadOrder ?? ["Unassigned"],
            assignmentToSquad: parsed.assignmentToSquad ?? {},
            squadEmoji: parsed.squadEmoji ?? {},
        };
    } catch {
        return {
            squadOrder: ["Unassigned"],
            assignmentToSquad: {},
            squadEmoji: {},
        };
    }
}

const squadMappings = loadSquadMappings();

function getUnslottedSquadName(): string {
    const explicitUnslotted = squadMappings.squadOrder.find((name) => /unslotted/i.test(name));
    return explicitUnslotted ?? "Unassigned";
}

function mapAssignmentToSquad(assignment: string | null | undefined): string {
    const unslottedSquad = getUnslottedSquadName();
    if (!assignment) return unslottedSquad;
    const mappedSquad = squadMappings.assignmentToSquad[assignment];
    return mappedSquad ?? unslottedSquad;
}

function buildDiscordTimestamp(date: Date): string {
    return `<t:${Math.floor(date.getTime() / 1000)}:F>`;
}

function buildDiscordRelativeTimestamp(date: Date): string {
    return `<t:${Math.floor(date.getTime() / 1000)}:R>`;
}

function parseFunOpTimeEst(input: string): Date | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    // Allow unix epoch seconds directly.
    if (/^\d{10}$/.test(trimmed)) {
        const epochMs = Number(trimmed) * 1000;
        const date = new Date(epochMs);
        return Number.isNaN(date.getTime()) ? null : date;
    }

    const cleaned = trimmed
        .replace(/\b(?:EST|EDT|ET)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();

    // Supports:
    // - "7 PM"
    // - "7:30 PM"
    // - "Sat 7:30 PM"
    // - "Saturday 7:30 PM"
    const match = cleaned.match(
        /^(?:(sunday|sun|monday|mon|tuesday|tue|wednesday|wed|thursday|thu|friday|fri|saturday|sat)\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i
    );
    if (!match) return null;

    const weekdayInput = match[1]?.toLowerCase();
    const hourRaw = Number(match[2]);
    const minute = Number(match[3] ?? "0");
    const meridiemRaw = match[4];
    if (!meridiemRaw) return null;
    const meridiem = meridiemRaw.toLowerCase();

    if (hourRaw < 1 || hourRaw > 12 || minute < 0 || minute > 59) return null;

    let hour24 = hourRaw % 12;
    if (meridiem === "pm") hour24 += 12;

    const weekdayMap: Record<string, string> = {
        sun: "Sun",
        sunday: "Sun",
        mon: "Mon",
        monday: "Mon",
        tue: "Tue",
        tuesday: "Tue",
        wed: "Wed",
        wednesday: "Wed",
        thu: "Thu",
        thursday: "Thu",
        fri: "Fri",
        friday: "Fri",
        sat: "Sat",
        saturday: "Sat",
    };
    let targetWeekday: string | null = null;
    if (weekdayInput) {
        const mappedWeekday = weekdayMap[weekdayInput];
        if (!mappedWeekday) return null;
        targetWeekday = mappedWeekday;
    }

    const probe = new Date(Date.now());
    probe.setSeconds(0, 0);
    probe.setMinutes(probe.getMinutes() + 1);

    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        weekday: "short",
        hour: "numeric",
        minute: "numeric",
        hour12: false,
    });

    for (let i = 0; i < 60 * 24 * 14; i++) {
        const parts = formatter.formatToParts(probe);
        const weekday = parts.find((p) => p.type === "weekday")?.value;
        const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "-1");
        const partMinute = Number(parts.find((p) => p.type === "minute")?.value ?? "-1");
        const weekdayMatches = targetWeekday ? weekday === targetWeekday : true;

        if (weekdayMatches && hour === hour24 && partMinute === minute) {
            return new Date(probe.getTime());
        }

        probe.setMinutes(probe.getMinutes() + 1);
    }

    return null;
}

export function getNextMainOpPostTime(from: Date = new Date()): Date {
    const probe = new Date(from.getTime());
    probe.setSeconds(0, 0);
    probe.setMinutes(probe.getMinutes() + 1);

    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        weekday: "short",
        hour: "numeric",
        minute: "numeric",
        hour12: false,
    });

    for (let i = 0; i < 60 * 24 * 8; i++) {
        const parts = formatter.formatToParts(probe);
        const weekday = parts.find((p) => p.type === "weekday")?.value;
        const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "-1");
        const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "-1");
        const isTargetDay = weekday === "Wed" || weekday === "Sat";

        if (isTargetDay && hour === 7 && minute === 0) {
            return new Date(probe.getTime());
        }

        probe.setMinutes(probe.getMinutes() + 1);
    }

    return new Date(Date.now() + 24 * 60 * 60 * 1000);
}

async function getUpcomingMainOpEvent(): Promise<{ title: string; description: string | null; startUtc: Date; endUtc: Date } | null> {
    const now = new Date();
    const event = await prisma.bd_op_event.findFirst({
        where: {
            cancelled: false,
            opType: {
                in: ["CAMPAIGN", "SIDE_OPERATION"],
            },
            startUtc: {
                gte: now,
            },
        },
        orderBy: {
            startUtc: "asc",
        },
        select: {
            title: true,
            description: true,
            startUtc: true,
            endUtc: true,
        },
    });

    if (!event) return null;
    return event;
}

async function buildSquadEmojiTitleMap(guild: Guild): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const entries = Object.entries(squadMappings.squadEmoji ?? {});
    if (entries.length === 0) return map;

    try {
        const emojis = await guild.emojis.fetch();
        for (const [emojiName, squadName] of entries) {
            const emoji = emojis.find((item) => item.name === emojiName);
            if (emoji) {
                map.set(squadName, `${emoji.toString()} ${squadName}`);
                continue;
            }
            map.set(squadName, `:${emojiName}: ${squadName}`);
        }
    } catch {
        for (const [emojiName, squadName] of entries) {
            map.set(squadName, `:${emojiName}: ${squadName}`);
        }
    }

    return map;
}

async function buildMainOpEmbed(messageId: string, signupStore: SignupStore, guild: Guild, expiresAtMs: number) {
    const userIds = Array.from(signupStore.get(messageId) ?? []);
    const squadMembers = new Map<string, string[]>();
    const squadEmojiTitles = await buildSquadEmojiTitleMap(guild);
    const postContext = signupPostContextStore.get(messageId);

    for (const squadName of squadMappings.squadOrder) {
        squadMembers.set(squadName, []);
    }

    for (const userId of userIds) {
        const dbUser = await prisma.user.findUnique({
            where: { discordId: userId },
            include: {
                bd_servicerecord: true,
            },
        });

        const assignment = dbUser?.bd_servicerecord?.Assignment;
        const squadName = mapAssignmentToSquad(assignment);
        let displayName = `<@${userId}>`;
        try {
            const guildMember = await guild.members.fetch(userId);
            displayName = guildMember.nickname ?? guildMember.displayName ?? guildMember.user.username;
        } catch {
            // Keep mention if member cannot be fetched in guild cache/API.
        }

        if (!squadMembers.has(squadName)) {
            squadMembers.set(squadName, []);
        }

        const members = squadMembers.get(squadName);
        if (members) {
            members.push(`> ${displayName}`);
        }
    }

    const fallbackDescription = "The biweekly operations for the Black Dagger Company";
    const fallbackTime = "Every Wednesday & Saturday at 7:00 PM EST";

    const embed = new EmbedBuilder()
        .setTitle(postContext?.title ?? "Op Day!")
        .setDescription(postContext?.description ?? fallbackDescription)
        .setColor(postContext?.color ?? 0xf39c12)
        .setFooter({ text: `Total signups: ${userIds.length}` })
        .setTimestamp();

    embed.addFields(
        { name: "Time", value: postContext?.timeFieldValue ?? fallbackTime, inline: false },
        {
            name: "Signups close",
            value: buildDiscordRelativeTimestamp(new Date(expiresAtMs)),
            inline: false,
        },
    );

    const displayedSquads = new Set<string>(squadMappings.squadOrder);

    for (const [squadName] of squadMembers) {
        if (!displayedSquads.has(squadName)) {
            displayedSquads.add(squadName);
        }
    }

    const orderedSquads = [
        ...squadMappings.squadOrder,
        ...Array.from(displayedSquads).filter((name) => !squadMappings.squadOrder.includes(name)),
    ];

    for (const squadName of orderedSquads) {
        const members = squadMembers.get(squadName) ?? [];
        embed.addFields({
            name: squadEmojiTitles.get(squadName) ?? squadName,
            value: members.length > 0 ? members.join("\n") : "No signups yet.",
            inline: true,
        });
    }

    return embed;
}

async function lockMainOpMessage(message: Message): Promise<void> {
    const messageId = message.id;
    const timeoutHandle = mainOpSignupTimeoutStore.get(messageId);
    if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        mainOpSignupTimeoutStore.delete(messageId);
    }

    try {
        const lockRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
                .setCustomId(MAINOP_SIGNUP_BUTTON_ID)
                .setLabel("Signups Closed")
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(true),
        );

        await message.edit({ components: [lockRow] });
        Logger.logEvent("MainOp", "Main op signup period ended", { messageId });
    } catch (err) {
        Logger.logError("MainOpLock", err);
    } finally {
        mainOpSignupExpiryStore.delete(messageId);
        signupPostContextStore.delete(messageId);
    }
}

function scheduleMainOpLock(message: Message, expiresAt: number): void {
    const messageId = message.id;
    const remainingMs = Math.max(0, expiresAt - Date.now());
    const timeoutHandle = setTimeout(async () => {
        await lockMainOpMessage(message);
    }, remainingMs);

    mainOpSignupTimeoutStore.set(messageId, timeoutHandle);
}

async function sendMainOpSignupMessage(
    channel: TextChannel,
    signupStore: SignupStore,
    postContext: SignupPostContext
): Promise<Message> {
    const expiresAt = Date.now() + MAINOP_SIGNUP_DURATION_MS;
    mainOpSignupExpiryStore.set("new-message", expiresAt);
    signupPostContextStore.set("new-message", postContext);
    const embed = await buildMainOpEmbed("new-message", signupStore, channel.guild, expiresAt);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(MAINOP_SIGNUP_BUTTON_ID)
            .setLabel("Sign Up")
            .setStyle(ButtonStyle.Success),
    );

    const message = await channel.send({
        embeds: [embed],
        components: [row],
    });

    signupStore.set(message.id, new Set<string>());
    mainOpSignupExpiryStore.set(message.id, expiresAt);
    signupPostContextStore.set(message.id, postContext);
    mainOpSignupExpiryStore.delete("new-message");
    signupPostContextStore.delete("new-message");
    scheduleMainOpLock(message, expiresAt);

    return message;
}

export async function postMainOpToChannel(
    channel: TextChannel,
    signupStore: SignupStore,
    source: "command" | "schedule" = "schedule",
    requestedBy?: { id: string; tag: string }
): Promise<Message> {
    const upcomingEvent = await getUpcomingMainOpEvent();
    const postContext: SignupPostContext = {
        title: upcomingEvent?.title ? `Main OP | ${upcomingEvent.title}` : "Op Day!",
        description: upcomingEvent?.description?.trim() || "The biweekly operations for the Black Dagger Company",
        timeFieldValue: upcomingEvent
            ? `${buildDiscordTimestamp(upcomingEvent.startUtc)} - ${buildDiscordTimestamp(upcomingEvent.endUtc)}\n🕒 ${buildDiscordRelativeTimestamp(upcomingEvent.startUtc)}`
            : "Every Wednesday & Saturday at 7:00 PM EST",
        color: 0xf39c12,
    };
    const message = await sendMainOpSignupMessage(channel, signupStore, postContext);

    Logger.logEvent("MainOp", `Main op signup message posted (${source})`, {
        source,
        requestedById: requestedBy?.id,
        requestedByTag: requestedBy?.tag,
        messageId: message.id,
        channelId: channel.id,
        closesAt: new Date(mainOpSignupExpiryStore.get(message.id) ?? Date.now()).toISOString(),
    });

    return message;
}

export async function handleMainOp(
    interaction: ChatInputCommandInteraction,
    signupStore: SignupStore
): Promise<void> {
    await interaction.deferReply();

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    try {
        const channel = interaction.channel;
        if (!channel || !(channel instanceof TextChannel)) {
            await interaction.editReply("This command must be used in a server text channel.");
            return;
        }

        await postMainOpToChannel(channel, signupStore, "command", {
            id: interaction.user.id,
            tag: interaction.user.tag,
        });

        await interaction.editReply("Main op signup post created.");
    } catch (err) {
        Logger.logError("MainOp", err);
        await interaction.editReply("Failed to create main op signup message.");
    }
}

export async function handleFunOp(
    interaction: ChatInputCommandInteraction,
    signupStore: SignupStore
): Promise<void> {
    await interaction.deferReply();

    const guild = interaction.guild;
    if (!guild) {
        await interaction.editReply("This command can only be used in a server.");
        return;
    }

    try {
        const channel = interaction.channel;
        if (!channel || !(channel instanceof TextChannel)) {
            await interaction.editReply("This command must be used in a server text channel.");
            return;
        }

        const titleInput = interaction.options.getString("title", true).trim();
        const descriptionInput = interaction.options.getString("description", true).trim();
        const timeInputEst = interaction.options.getString("time_est", true).trim();
        const parsedFunOpTime = parseFunOpTimeEst(timeInputEst);

        if (!parsedFunOpTime) {
            await interaction.editReply(
                "Could not parse `time_est`. Try `7:30 PM`, `Sat 7:30 PM`, or `Saturday 7:30 PM` (EST assumed)."
            );
            return;
        }

        const postContext: SignupPostContext = {
            title: `Fun OP | ${titleInput}`,
            description: descriptionInput,
            timeFieldValue: `${buildDiscordTimestamp(parsedFunOpTime)}\n🕒 ${buildDiscordRelativeTimestamp(parsedFunOpTime)}`,
            color: 0x2ecc71,
        };

        await sendMainOpSignupMessage(channel, signupStore, postContext);

        await interaction.editReply("Fun op signup post created.");
    } catch (err) {
        Logger.logError("FunOp", err);
        await interaction.editReply("Failed to create fun op signup message.");
    }
}

export async function handleMainOpSignup(
    interaction: ButtonInteraction,
    signupStore: SignupStore
): Promise<void> {
    if (interaction.customId !== MAINOP_SIGNUP_BUTTON_ID) return;
    if (!interaction.message?.id) return;

    const messageId = interaction.message.id;
    const guild = interaction.guild;

    if (!guild) {
        await interaction.reply({ content: "This interaction must be used inside a server.", flags: MessageFlags.Ephemeral });
        return;
    }

    try {
        const dbUser = await prisma.user.findUnique({
            where: { discordId: interaction.user.id },
            include: { bd_servicerecord: true },
        });

        if (!dbUser?.bd_servicerecord) {
            await interaction.reply({
                content: "You must have an active service record to sign up.",
                flags: MessageFlags.Ephemeral,
            });
            return;
        }

        const now = Date.now();
        const expiresAt = mainOpSignupExpiryStore.get(messageId) ?? (interaction.message.createdTimestamp + MAINOP_SIGNUP_DURATION_MS);
        mainOpSignupExpiryStore.set(messageId, expiresAt);

        if (now >= expiresAt) {
            const lockRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                    .setCustomId(MAINOP_SIGNUP_BUTTON_ID)
                    .setLabel("Signups Closed")
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(true),
            );
            await interaction.message.edit({ components: [lockRow] });
            await interaction.reply({
                content: "Signups are closed for this main op post.",
                flags: MessageFlags.Ephemeral,
            });
            mainOpSignupExpiryStore.delete(messageId);
            return;
        }

        const signups = signupStore.get(messageId) ?? new Set<string>();
        signups.add(interaction.user.id);
        signupStore.set(messageId, signups);

        const updatedEmbed = await buildMainOpEmbed(messageId, signupStore, guild, expiresAt);
        await interaction.message.edit({ embeds: [updatedEmbed] });

        await interaction.reply({
            content: "You are signed up. The roster has been updated.",
            flags: MessageFlags.Ephemeral,
        });
    } catch (err) {
        Logger.logError("MainOpSignup", err);
        await interaction.reply({
            content: "Something went wrong while adding your signup.",
            flags: MessageFlags.Ephemeral,
        });
    }
}

export async function handleCheckNextMainPost(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
        const nextPostTime = getNextMainOpPostTime();
        const ts = Math.floor(nextPostTime.getTime() / 1000);

        await interaction.editReply(
            `Next scheduled main op signup post: <t:${ts}:F> (${buildDiscordRelativeTimestamp(nextPostTime)})`
        );
    } catch (err) {
        Logger.logError("CheckNextMainPost", err);
        await interaction.editReply("Failed to calculate the next main op post time.");
    }
}
