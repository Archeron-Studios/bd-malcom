import { ChatInputCommandInteraction, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from "discord.js";
import type { AutocompleteInteraction, ButtonInteraction } from "discord.js";
import { Logger } from "../../classes/Logger.js";
import {
    ArcheronApiError,
    isArcheronPanelConfigured,
    listInstances,
    uploadMission,
    type ArcheronInstance,
} from "../../lib/archeronPanel.js";

const MAX_PBO_BYTES = 100 * 1024 * 1024; // 100MB
const AUTOCOMPLETE_DEADLINE_MS = 2500;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const PROGRESS_EDIT_MIN_INTERVAL_MS = 1500;
const NOT_CONFIGURED_MESSAGE =
    "Mission upload isn't configured on this bot yet (missing `ARCHERON_PANEL_URL` / `ARCHERON_API_KEY`). Ask a bot admin to set it up.";

export async function handleUploadPboInfoButton(interaction: ButtonInteraction): Promise<void> {
    if (interaction.customId !== "upload_pbo_info") return;

    await interaction.reply({
        content:
            "Use `/sendpbo file:<your .pbo> server:<pick from list>`. Start typing in `server` to search the Arma 3 servers, " +
            "then attach your `.pbo`. Only `.pbo` files are accepted, and a mission with the same file name on that server is replaced.",
        flags: MessageFlags.Ephemeral,
    });
}

export async function handleUploadPbo(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply();

    try {
        const embed = new EmbedBuilder()
            .setTitle("Upload PBO File")
            .setDescription(
                "To upload a mission `.pbo` straight to an Arma 3 server:\n\n" +
                "1️ Run `/sendpbo file:<your .pbo> server:<pick from list>`\n" +
                "2️ Attach your `.pbo` file to `file`\n" +
                "3️ Start typing in `server` and pick the server from the list\n\n" +
                "**Note:** Only `.pbo` files are accepted. A mission with the same file name on that server is replaced."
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

function instanceLabel(instance: ArcheronInstance): string {
    const label = `${instance.name} · ${instance.node.name}${instance.node.online ? "" : " (offline)"}`;
    return label.length > 100 ? `${label.slice(0, 97)}...` : label;
}

export async function handleSendPboAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const focused = interaction.options.getFocused(true);
    if (focused.name !== "server" || !isArcheronPanelConfigured()) {
        await interaction.respond([]).catch(() => undefined);
        return;
    }

    let instances: ArcheronInstance[] = [];
    try {
        instances = await Promise.race([
            listInstances(),
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("Instance list timed out")), AUTOCOMPLETE_DEADLINE_MS),
            ),
        ]);
    } catch (err) {
        Logger.logError("SendPBO", err);
    }

    const query = String(focused.value).trim().toLowerCase();
    const choices = instances
        .filter(
            (i) => !query || i.name.toLowerCase().includes(query) || i.node.name.toLowerCase().includes(query),
        )
        .slice(0, 25)
        .map((i) => ({ name: instanceLabel(i), value: i.id }));

    await interaction.respond(choices).catch((err) => Logger.logError("SendPBO", err));
}

/** Autocomplete submits the instance id; typed text falls back to a case-insensitive exact name match. */
function resolveInstance(instances: ArcheronInstance[], value: string): ArcheronInstance | "ambiguous" | null {
    const byId = instances.find((i) => i.id === value);
    if (byId) return byId;
    const wanted = value.trim().toLowerCase();
    const byName = instances.filter((i) => i.name.toLowerCase() === wanted);
    if (byName.length > 1) return "ambiguous";
    return byName[0] ?? null;
}

function describeUploadError(err: unknown): string {
    if (!(err instanceof ArcheronApiError)) {
        return err instanceof Error ? err.message : String(err);
    }
    switch (err.status) {
        case 401:
            return `${err.message} (the bot's panel API key is invalid or revoked — tell a bot admin)`;
        case 404:
            return `${err.message} (the server no longer exists or this bot isn't allowed to upload to it)`;
        case 409:
            return `${err.message} (the server's node is offline — try again once it's back)`;
        case 429:
            return `${err.message} (the panel is rate limiting uploads — wait a minute and try again)`;
        default:
            return err.message;
    }
}

async function downloadAttachment(url: string): Promise<Buffer> {
    const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) {
        throw new Error(`Failed to download the attachment from Discord (HTTP ${res.status}).`);
    }
    return Buffer.from(await res.arrayBuffer());
}

export async function handleSendPbo(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!isArcheronPanelConfigured()) {
        await interaction.reply({ content: NOT_CONFIGURED_MESSAGE, flags: MessageFlags.Ephemeral });
        return;
    }

    await interaction.deferReply();

    const attachment = interaction.options.getAttachment("file", true);
    const serverValue = interaction.options.getString("server", true);
    let serverName = serverValue;

    try {
        Logger.logEvent('SendPBO', `Upload attempt by ${interaction.user.tag}`, {
            fileName: attachment.name,
            fileSize: attachment.size,
            server: serverValue,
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
        if (attachment.size > MAX_PBO_BYTES) {
            Logger.logEvent('SendPBO', `REJECTED - File too large: ${attachment.name}`, {
                userId: interaction.user.id,
                size: attachment.size,
                maxSize: MAX_PBO_BYTES,
                reason: 'Exceeds 100MB limit'
            });
            await interaction.editReply("File too large! Maximum file size is 100MB.");
            return;
        }

        const instance = resolveInstance(await listInstances(), serverValue);
        if (instance === "ambiguous" || instance === null) {
            Logger.logEvent('SendPBO', `REJECTED - Unknown server: ${serverValue}`, {
                userId: interaction.user.id,
                reason: instance === "ambiguous" ? 'Ambiguous server name' : 'Unknown server'
            });
            await interaction.editReply(
                instance === "ambiguous"
                    ? `More than one server is called **${serverValue}**. Pick the exact one from the \`server\` list.`
                    : `Unknown server **${serverValue}**. Start typing in the \`server\` option and pick one from the list.`,
            );
            return;
        }
        serverName = instance.name;

        await interaction.editReply(`Downloading **${attachment.name}** from Discord...`);
        console.log(`[SendPBO] Downloading ${attachment.name} from ${interaction.user.tag}...`);
        const bytes = await downloadAttachment(attachment.url);

        let lastStep = -1;
        let lastEditAt = 0;
        let pendingEdit: Promise<unknown> | null = null;
        const onProgress = (sent: number, total: number): void => {
            const percent = total === 0 ? 100 : Math.floor((sent / total) * 100);
            const step = Math.floor(percent / 10);
            const now = Date.now();
            if (step === lastStep || pendingEdit || now - lastEditAt < PROGRESS_EDIT_MIN_INTERVAL_MS) return;
            lastStep = step;
            lastEditAt = now;
            pendingEdit = interaction
                .editReply(`Uploading **${attachment.name}** to **${instance.name}**: ${percent}%`)
                .catch(() => undefined)
                .finally(() => {
                    pendingEdit = null;
                });
        };

        console.log(`[SendPBO] Uploading ${attachment.name} (${bytes.length} bytes) to ${instance.name} (${instance.id})`);
        const result = await uploadMission(
            instance.id,
            attachment.name,
            bytes,
            `${interaction.user.tag} (${interaction.user.id})`,
            onProgress,
        );
        await pendingEdit;

        Logger.logEvent('SendPBO', `SUCCESS - File uploaded: ${result.file.name}`, {
            userId: interaction.user.id,
            username: interaction.user.tag,
            originalFileName: attachment.name,
            savedFileName: result.file.name,
            fileSize: bytes.length,
            instanceId: result.instance.id,
            instanceName: result.instance.name,
            serverPath: result.file.path
        });

        const successEmbed = new EmbedBuilder()
            .setTitle("PBO File Uploaded Successfully")
            .setDescription(
                `**File:** ${result.file.name}\n` +
                `**Size:** ${formatBytes(result.file.size ?? bytes.length)}\n` +
                `**Server:** ${result.instance.name}\n\n` +
                "Replaced any existing mission with the same file name on that server."
            )
            .setColor(0x00ae86)
            .setFooter({ text: `Uploaded by ${interaction.user.tag}` })
            .setTimestamp();

        await interaction.editReply({ content: "", embeds: [successEmbed] });
    } catch (err) {
        console.error("[SendPBO] Error:", err);
        Logger.logError('SendPBO', err);
        Logger.logEvent('SendPBO', `FAILED - Upload error for ${interaction.user.tag}`, {
            userId: interaction.user.id,
            fileName: attachment.name,
            server: serverName,
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof ArcheronApiError ? { status: err.status, code: err.code } : {})
        });
        await interaction
            .editReply({
                content: `Failed to upload **${attachment.name}** to **${serverName}**: ${describeUploadError(err)}`,
                embeds: [],
            })
            .catch(() => undefined);
    }
}

function formatBytes(bytes: number): string {
    if (bytes === 0) return "0 Bytes";
    const k = 1024;
    const sizes = ["Bytes", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return Math.round(bytes / Math.pow(k, i) * 100) / 100 + " " + sizes[i];
}
