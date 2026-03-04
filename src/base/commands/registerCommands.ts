import { REST, Routes, SlashCommandBuilder } from "discord.js";

// NEW SLASH CMDS HERE - gets it registered, the cmd then goes to CustomClient.ts

const commands = [
    new SlashCommandBuilder()
        .setName("getroleid")
        .setDescription("Generates a CSV of all server roles with their IDs"),
    new SlashCommandBuilder()
        .setName("forcesync")
        .setDescription("Forces a role sync from the database for all members"),
    new SlashCommandBuilder()
        .setName("uploadpbo")
        .setDescription("Get instructions to upload a PBO file"),
    new SlashCommandBuilder()
        .setName("sendpbo")
        .setDescription("Upload a PBO file to the server")
        .addAttachmentOption(option =>
            option
                .setName("file")
                .setDescription("The .pbo file to upload")
                .setRequired(true)
        ),
];

export async function registerCommands(token: string, clientId: string, guildId: string): Promise<void> {
    const rest = new REST({ version: "10" }).setToken(token);

    try {
        console.log("[Commands] Registering slash commands...");
        await rest.put(
            Routes.applicationGuildCommands(clientId, guildId),
            { body: commands.map((cmd) => cmd.toJSON()) },
        );
        console.log("[Commands] Slash commands registered successfully.");
    } catch (err) {
        console.error("[Commands] Failed to register slash commands:", err);
    }
}
