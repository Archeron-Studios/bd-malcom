import { ChatInputCommandInteraction, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } from "discord.js";
import * as fs from "fs";
import * as path from "path";
import * as https from "https";
import * as http from "http";
import { ConfigLoader } from "../../classes/ConfigLoader.js";
import { Logger } from "../../classes/Logger.js";

const config = ConfigLoader.loadConfig();

export async function handleUploadPbo(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();

    try {
        const embed = new EmbedBuilder()
            .setTitle("Upload PBO File")
            .setDescription(
                "To upload a `.pbo` file:\n\n" +
                "1️ Click the button below\n" +
                "2️ Use the `/sendpbo` command in the opened channel\n" +
                "3️ Attach your `.pbo` file to that command\n\n" +
                "**Note:** Only `.pbo` files are accepted."
            )
            .setColor(0x5865F2)
            .setTimestamp();

        const button = new ButtonBuilder()
            .setCustomId("upload_pbo_info")
            .setLabel("ℹHow to Upload")
            .setStyle(ButtonStyle.Primary);

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(button);

        await interaction.editReply({
            embeds: [embed],
            components: [row]
        });

        console.log(`[UploadPBO] Upload instructions sent to ${interaction.user.tag}`);
    } catch (err) {
        console.error("[UploadPBO] Error:", err);
        await interaction.editReply("Failed to display upload instructions. Check logs for details.");
    }
}

export async function handleSendPbo(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();

    try {
        const attachment = interaction.options.getAttachment("file", true);

        Logger.logEvent('SendPBO', `Upload attempt by ${interaction.user.tag}`, {
            fileName: attachment.name,
            fileSize: attachment.size,
            userId: interaction.user.id
        });

        // file extension
        if (!attachment.name.toLowerCase().endsWith(".pbo")) {
            Logger.logEvent('SendPBO', `REJECTED - Invalid file type: ${attachment.name}`, {
                userId: interaction.user.id,
                reason: 'Not a .pbo file'
            });
            await interaction.editReply("Invalid file type! Only `.pbo` files are accepted.");
            return;
        }

        // file limit
        const maxSize = 100 * 1024 * 1024; // 100MB
        if (attachment.size > maxSize) {
            Logger.logEvent('SendPBO', `REJECTED - File too large: ${attachment.name}`, {
                userId: interaction.user.id,
                size: attachment.size,
                maxSize: maxSize,
                reason: 'Exceeds 100MB limit'
            });
            await interaction.editReply("File too large! Maximum file size is 100MB.");
            return;
        }

        // Create temp directory if it doesn't exist
        const tempDir = path.resolve(config.pboUploadDir);
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }

        // Use original filename, handle duplicates with counter
        const originalName = attachment.name;
        const baseName = path.basename(originalName, '.pbo');
        const extension = '.pbo';
        
        let finalFilename = originalName;
        let filePath = path.join(tempDir, finalFilename);
        let counter = 1;
        
        // If file exists, add counter (filename (1).pbo, filename (2).pbo, etc.)
        while (fs.existsSync(filePath)) {
            finalFilename = `${baseName} (${counter})${extension}`;
            filePath = path.join(tempDir, finalFilename);
            counter++;
        }

        console.log(`[SendPBO] Downloading ${attachment.name} from ${interaction.user.tag}...`);
        console.log(`[SendPBO] Upload directory: ${tempDir}`);

        // Download the file
        await downloadFile(attachment.url, filePath);

        console.log(`[SendPBO] File saved to: ${filePath}`);

        Logger.logEvent('SendPBO', `SUCCESS - File uploaded: ${finalFilename}`, {
            userId: interaction.user.id,
            username: interaction.user.tag,
            originalFileName: attachment.name,
            savedFileName: finalFilename,
            fileSize: attachment.size,
            fullPath: filePath,
            uploadDirectory: tempDir
        });

        const successEmbed = new EmbedBuilder()
            .setTitle("PBO File Uploaded Successfully")
            .setDescription(`**File:** ${attachment.name}\n**Size:** ${formatBytes(attachment.size)}\n**Saved as:** ${finalFilename}`)
            .setColor(0x00ae86)
            .setFooter({ text: `Uploaded by ${interaction.user.tag}` })
            .setTimestamp();

        await interaction.editReply({ embeds: [successEmbed] });
    } catch (err) {
        console.error("[SendPBO] Error:", err);
        Logger.logError('SendPBO', err);
        Logger.logEvent('SendPBO', `FAILED - Upload error for ${interaction.user.tag}`, {
            userId: interaction.user.id,
            error: err instanceof Error ? err.message : String(err)
        });
        await interaction.editReply("Failed to upload file. Check logs for details.");
    }
}

function downloadFile(url: string, destination: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(destination);
        const protocol = url.startsWith("https") ? https : http;

        protocol.get(url, (response) => {
            if (response.statusCode !== 200) {
                reject(new Error(`Failed to download file: ${response.statusCode}`));
                return;
            }

            response.pipe(file);

            file.on("finish", () => {
                file.close();
                resolve();
            });
        }).on("error", (err) => {
            fs.unlink(destination, () => {}); // Delete partial file
            reject(err);
        });

        file.on("error", (err) => {
            fs.unlink(destination, () => {}); // Delete partial file
            reject(err);
        });
    });
}

function formatBytes(bytes: number): string {
    if (bytes === 0) return "0 Bytes";
    const k = 1024;
    const sizes = ["Bytes", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return Math.round(bytes / Math.pow(k, i) * 100) / 100 + " " + sizes[i];
}
