import { ChatInputCommandInteraction, EmbedBuilder, AttachmentBuilder } from "discord.js";

export async function handleGetRoleId(interaction: ChatInputCommandInteraction): Promise<void> {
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
        console.log(`[GetRoleId] Exported ${sorted.length} roles for ${interaction.user.tag}`);
    } catch (err) {
        console.error("[GetRoleId] Error:", err);
        await interaction.editReply("Failed to generate roles CSV. Check logs for details.");
    }
}
