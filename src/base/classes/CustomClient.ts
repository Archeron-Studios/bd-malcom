import { AttachmentBuilder, Client, EmbedBuilder, GatewayIntentBits, TextChannel } from "discord.js"
import type ICustomClient from "../interfaces/iCustomClient.js";
import type { IConfig } from "../interfaces/iConfig.js";
import { ConfigLoader } from "./ConfigLoader.js";
import { RoleSyncService } from "./RoleSyncService.js";
import type { SyncResult } from "./RoleSyncService.js";
import { registerCommands } from "../commands/registerCommands.js";

export default class CustomClient extends Client implements ICustomClient {
    config: IConfig;

    constructor() {
        super({intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]});
        this.config = ConfigLoader.loadConfig();
    }

    Init(): void {
        this.on("ready", async () => {
            console.log("Logged in");

            // register
            await registerCommands(this.config.token, this.config.clientId, this.config.guildId);

            const helloChannel = await this.getHelloChannel();
            await this.sendHelloWorld(helloChannel);
            await this.syncRoles(helloChannel);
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
            }
        });

        this.login(this.config.token)
            .catch((err) => console.error(err));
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
        } catch (err) {
            console.error("[ForceSync] Error:", err);
            await interaction.editReply("Failed to run force sync. Check logs for details.");
        }
    }
}