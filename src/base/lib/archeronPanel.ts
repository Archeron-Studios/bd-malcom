import { createHash } from "node:crypto";
import { Logger } from "../classes/Logger.js";

export interface ArcheronInstance {
    id: string;
    name: string;
    game: string;
    status: string;
    node: { id: string; name: string; online: boolean };
}

export interface ArcheronUploadResult {
    file: { name: string; path: string; size: number | null };
    instance: { id: string; name: string };
}

export class ArcheronApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code: string,
    ) {
        super(message);
        this.name = "ArcheronApiError";
    }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const CHUNK_TIMEOUT_MS = 60_000;
const COMPLETE_TIMEOUT_MS = 60_000;
const CANCEL_TIMEOUT_MS = 15_000;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const INSTANCE_CACHE_TTL_MS = 60_000;
const MAX_RATE_LIMIT_RETRIES = 3;

let instanceCache: { at: number; instances: ArcheronInstance[] } | null = null;
let instanceFetch: Promise<ArcheronInstance[]> | null = null;

function panelSettings(): { baseUrl: string; apiKey: string } | null {
    const baseUrl = process.env.ARCHERON_PANEL_URL?.trim().replace(/\/+$/, "") ?? "";
    const apiKey = process.env.ARCHERON_API_KEY?.trim() ?? "";
    if (!baseUrl || !apiKey) return null;
    return { baseUrl, apiKey };
}

export function isArcheronPanelConfigured(): boolean {
    return panelSettings() !== null;
}

/** Panel URL for logs; never exposes the API key. */
export function archeronPanelUrl(): string | null {
    return panelSettings()?.baseUrl ?? null;
}

/** HTTP header values must be Latin-1; Discord tags can contain anything. */
function headerSafe(value: string): string {
    return value.replace(/[^\x20-\x7e]/g, "?").slice(0, 200);
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(res: Response, attempt: number): number {
    const header = Number(res.headers.get("retry-after"));
    const ms = Number.isFinite(header) && header > 0 ? header * 1000 : 1000 * 2 ** attempt;
    return Math.min(ms, 10_000);
}

async function readApiError(res: Response): Promise<ArcheronApiError> {
    let code = `http_${res.status}`;
    let message = `Archeron panel returned HTTP ${res.status}.`;
    try {
        const body = (await res.json()) as { code?: unknown; message?: unknown };
        if (typeof body.code === "string") code = body.code;
        if (typeof body.message === "string" && body.message.trim()) message = body.message;
    } catch {
        // Non-JSON error body (proxy page etc.); keep the generic message.
    }
    return new ArcheronApiError(message, res.status, code);
}

interface RequestOptions {
    body?: Uint8Array | string;
    contentType?: string;
    uploadedBy?: string;
    timeoutMs?: number;
    retryRateLimit?: boolean;
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const settings = panelSettings();
    if (!settings) {
        throw new ArcheronApiError("Mission upload isn't configured on this bot.", 0, "not_configured");
    }

    const headers: Record<string, string> = { Authorization: `Bearer ${settings.apiKey}` };
    if (options.contentType) headers["Content-Type"] = options.contentType;
    if (options.uploadedBy) headers["X-Uploaded-By"] = headerSafe(options.uploadedBy);

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
            res = await fetch(`${settings.baseUrl}${path}`, {
                method,
                headers,
                ...(options.body !== undefined ? { body: options.body } : {}),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (err) {
            if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
                throw new ArcheronApiError(
                    `The Archeron panel didn't respond within ${Math.round(timeoutMs / 1000)}s.`,
                    0,
                    "timeout",
                );
            }
            const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : "";
            throw new ArcheronApiError(`Couldn't reach the Archeron panel${cause}.`, 0, "network_error");
        }

        if (res.status === 429 && options.retryRateLimit !== false && attempt < MAX_RATE_LIMIT_RETRIES) {
            await res.body?.cancel().catch(() => undefined);
            await sleep(retryAfterMs(res, attempt));
            continue;
        }
        if (!res.ok) throw await readApiError(res);
        if (res.status === 204) return undefined as T;
        return (await res.json()) as T;
    }
}

/** Instances this API key may upload to. Cached in memory for about a minute. */
export async function listInstances(): Promise<ArcheronInstance[]> {
    if (instanceCache && Date.now() - instanceCache.at < INSTANCE_CACHE_TTL_MS) {
        return instanceCache.instances;
    }
    if (!instanceFetch) {
        instanceFetch = request<{ instances: ArcheronInstance[] }>("GET", "/api/v1/instances")
            .then(({ instances }) => {
                instanceCache = { at: Date.now(), instances };
                return instances;
            })
            .finally(() => {
                instanceFetch = null;
            });
    }
    return instanceFetch;
}

/**
 * Uploads a mission .pbo to an instance: begin, ordered chunk PUTs, complete.
 * A file with the same name on that server is replaced.
 */
export async function uploadMission(
    instanceId: string,
    fileName: string,
    bytes: Buffer,
    uploadedBy: string,
    onProgress?: (sentBytes: number, totalBytes: number) => void,
): Promise<ArcheronUploadResult> {
    const instancePath = `/api/v1/instances/${encodeURIComponent(instanceId)}/missions/uploads`;
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const begin = await request<{ uploadId: string; chunkSize: number }>("POST", instancePath, {
        body: JSON.stringify({ fileName, size: bytes.length, sha256 }),
        contentType: "application/json",
        uploadedBy,
    });

    const chunkSize =
        Number.isSafeInteger(begin.chunkSize) && begin.chunkSize > 0
            ? Math.min(begin.chunkSize, MAX_CHUNK_BYTES)
            : MAX_CHUNK_BYTES;
    const uploadPath = `${instancePath}/${encodeURIComponent(begin.uploadId)}`;

    try {
        let offset = 0;
        onProgress?.(0, bytes.length);
        while (offset < bytes.length) {
            const chunk = bytes.subarray(offset, offset + chunkSize);
            await request<{ received: number }>("PUT", `${uploadPath}?offset=${offset}`, {
                body: chunk,
                contentType: "application/octet-stream",
                uploadedBy,
                timeoutMs: CHUNK_TIMEOUT_MS,
            });
            offset += chunk.length;
            onProgress?.(offset, bytes.length);
        }

        return await request<ArcheronUploadResult>("POST", `${uploadPath}/complete`, {
            uploadedBy,
            timeoutMs: COMPLETE_TIMEOUT_MS,
        });
    } catch (err) {
        await cancelUpload(instanceId, begin.uploadId, uploadPath, uploadedBy);
        throw err;
    }
}

/** Best effort: never throws, so the caller always surfaces the original upload error. */
async function cancelUpload(instanceId: string, uploadId: string, uploadPath: string, uploadedBy: string): Promise<void> {
    try {
        await request<void>("DELETE", uploadPath, {
            uploadedBy,
            timeoutMs: CANCEL_TIMEOUT_MS,
            retryRateLimit: false,
        });
        Logger.logEvent("SendPBO", "Cancelled failed upload on the panel", { instanceId, uploadId });
    } catch (err) {
        if (err instanceof ArcheronApiError && err.status === 501) {
            Logger.logEvent("SendPBO", "Agent can't cancel uploads; it removes the partial file after 30 minutes", {
                instanceId,
                uploadId,
            });
            return;
        }
        Logger.logEvent("SendPBO", "Failed to cancel upload on the panel (ignored)", {
            instanceId,
            uploadId,
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof ArcheronApiError ? { status: err.status, code: err.code } : {}),
        });
    }
}
