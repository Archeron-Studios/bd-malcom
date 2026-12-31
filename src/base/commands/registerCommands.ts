import { ChannelType, REST, Routes, SlashCommandBuilder } from "discord.js";
import { Logger } from "../classes/Logger.js";
import type { IConfig } from "../interfaces/iConfig.js";
import type { GuildProfile } from "../interfaces/iRuntime.js";

// NEW SLASH CMDS HERE - gets it registered, the cmd then goes to CustomClient.ts

type JsonCommand = { toJSON: () => unknown };

function buildCommands(config: IConfig, profile: GuildProfile): JsonCommand[] {
    const commands: JsonCommand[] = [
        new SlashCommandBuilder()
            .setName("getroleid")
            .setDescription("Generates a CSV of all server roles with their IDs"),
        new SlashCommandBuilder()
            .setName("honeypot")
            .setDescription("Configure anti-spam honeypot trap channels")
            .addSubcommand((sub) =>
                sub.setName("setup").setDescription("Create a honeypot channel and enable protection")
                    .addStringOption((opt) =>
                        opt.setName("name").setDescription("Channel name (default: honeypot)"),
                    ),
            )
            .addSubcommand((sub) =>
                sub.setName("status").setDescription("Show current honeypot configuration"),
            )
            .addSubcommand((sub) =>
                sub.setName("enable").setDescription("Enable honeypot protection"),
            )
            .addSubcommand((sub) =>
                sub.setName("disable").setDescription("Disable honeypot protection"),
            )
            .addSubcommand((sub) =>
                sub
                    .setName("action")
                    .setDescription("Set what happens when someone posts in a honeypot channel")
                    .addStringOption((opt) =>
                        opt
                            .setName("type")
                            .setDescription("kick = softban (default), ban = permanent ban")
                            .setRequired(true)
                            .addChoices(
                                { name: "Kick (softban)", value: "kick" },
                                { name: "Ban", value: "ban" },
                            ),
                    ),
            )
            .addSubcommand((sub) =>
                sub
                    .setName("add-channel")
                    .setDescription("Mark an existing channel as a honeypot trap")
                    .addChannelOption((opt) =>
                        opt.setName("channel").setDescription("Text channel to use as honeypot").setRequired(true),
                    ),
            ),
        new SlashCommandBuilder()
            .setName("reactionrole")
            .setDescription("Post messages that give roles when members react")
            .addSubcommand((sub) =>
                sub
                    .setName("post")
                    .setDescription("Post a new reaction-role message")
                    .addChannelOption((opt) =>
                        opt
                            .setName("channel")
                            .setDescription("Channel to post the message in")
                            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                            .setRequired(true),
                    )
                    .addStringOption((opt) =>
                        opt
                            .setName("title")
                            .setDescription("Title shown on the message")
                            .setRequired(true)
                            .setMaxLength(256),
                    )
                    .addStringOption((opt) =>
                        opt
                            .setName("message")
                            .setDescription("Text shown above the reaction list")
                            .setMaxLength(2000),
                    ),
            )
            .addSubcommand((sub) =>
                sub.setName("list").setDescription("List reaction-role messages"),
            )
            .addSubcommand((sub) =>
                sub
                    .setName("remove")
                    .setDescription("Stop a reaction-role message from giving roles")
                    .addStringOption((opt) =>
                        opt
                            .setName("message")
                            .setDescription("Message link, or the message ID")
                            .setRequired(true),
                    )
                    .addBooleanOption((opt) =>
                        opt
                            .setName("delete_message")
                            .setDescription("Also delete the Discord message (default: yes)"),
                    ),
            ),
    ];

    if (profile !== "black-dagger") {
        return commands;
    }

    commands.push(
        new SlashCommandBuilder()
            .setName("forcesync")
            .setDescription("Force full member sync: roles + nicknames from the database"),
        new SlashCommandBuilder()
            .setName("forcerolesync")
            .setDescription("Force role sync only (no nickname changes)"),
        new SlashCommandBuilder()
            .setName("forcenamesync")
            .setDescription("Force nickname sync only (no role changes)"),
        new SlashCommandBuilder()
            .setName("namecheck")
            .setDescription("Check nicknames vs database template (dry run — no changes)"),
        new SlashCommandBuilder()
            .setName("uploadpbo")
            .setDescription("Get instructions to upload a PBO file"),
        new SlashCommandBuilder()
            .setName("sendpbo")
            .setDescription("Upload a mission .pbo to an Arma 3 server")
            .addAttachmentOption(option =>
                option
                    .setName("file")
                    .setDescription("The .pbo file to upload")
                    .setRequired(true)
            )
            .addStringOption(option =>
                option
                    .setName("server")
                    .setDescription("Server to upload to (start typing to search)")
                    .setRequired(true)
                    .setAutocomplete(true)
            ),
    );

    if (!config.features.operationCommandsEnabled) {
        return commands;
    }

    commands.push(
        new SlashCommandBuilder()
            .setName("mainop")
            .setDescription("Create a main operation signup embed")
            .addStringOption((option) =>
                option
                    .setName("region")
                    .setDescription("Post the next op for this region. NA is Alpha Company, EU is Bravo Company.")
                    .addChoices(
                        { name: "NA — Alpha Company", value: "NA" },
                        { name: "EU — Bravo Company", value: "EU" },
                    ),
            ),
        new SlashCommandBuilder()
            .setName("funop")
            .setDescription("Create a fun operation signup embed from the calendar"),
        new SlashCommandBuilder()
            .setName("gamenight")
            .setDescription("Create a game night attendance post (manual details)")
            .addStringOption((option) =>
                option.setName("title").setDescription("Title for the game night").setRequired(true),
            )
            .addStringOption((option) =>
                option.setName("description").setDescription("Description").setRequired(true),
            )
            .addStringOption((option) =>
                option
                    .setName("time_est")
                    .setDescription("Time in EST (example: Saturday 7:30 PM EST)")
                    .setRequired(true),
            ),
        new SlashCommandBuilder()
            .setName("checknextmainpost")
            .setDescription("Show timestamp for the next scheduled main op post"),
        new SlashCommandBuilder()
            .setName("clearsignups")
            .setDescription("Clear stored signup roster data (main op admins)")
            .addStringOption((option) =>
                option
                    .setName("scope")
                    .setDescription("What to clear (default: current/upcoming op)")
                    .addChoices(
                        { name: "Current / upcoming op", value: "current" },
                        { name: "All ended operations", value: "ended" },
                    ),
            ),
        new SlashCommandBuilder()
            .setName("resetannouncement")
            .setDescription("Reset the current signup announcement — clears roster, LOAs, reopens signups"),
    );

    return commands;
}

export async function registerCommands(
    token: string,
    clientId: string,
    guildId: string,
    config: IConfig,
    profile: GuildProfile = "black-dagger",
): Promise<void> {
    const rest = new REST({ version: "10" }).setToken(token);
    const commands = buildCommands(config, profile);

    try {
        console.log(`[Commands] Registering slash commands for guild ${guildId} (${profile})...`);
        const body = commands.map((cmd) => cmd.toJSON());
        await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body });
        const names = body
            .map((c) => (typeof c === "object" && c !== null && "name" in c ? String((c as { name: string }).name) : "?"))
            .join(", ");
        console.log("[Commands] Slash commands registered successfully.");
        Logger.logEvent("Commands", `Guild slash commands registered (${body.length})`, {
            guildId,
            applicationId: clientId,
            profile,
            names,
        });
    } catch (err) {
        console.error("[Commands] Failed to register slash commands:", err);
        Logger.logError("Commands", err);
        Logger.logEvent("Commands", "Guild slash command registration failed — check token, client ID, guild ID, and bot `applications.commands` scope", {
            guildId,
            applicationId: clientId,
        });
    }
}

export async function registerCommandsForEnabledGuilds(
    token: string,
    clientId: string,
    guilds: Array<{ id: string; profile: GuildProfile; config: IConfig }>,
): Promise<void> {
    for (const guild of guilds) {
        await registerCommands(token, clientId, guild.id, guild.config, guild.profile);
    }
}
