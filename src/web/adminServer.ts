import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { randomBytes, timingSafeEqual } from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { ConfigLoader } from '../base/classes/ConfigLoader.js';
import { Logger } from '../base/classes/Logger.js';
import type CustomClient from '../base/classes/CustomClient.js';
import type { IBotSettings } from '../base/interfaces/iConfig.js';

const MAX_BODY = 64_000;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

function getLegacyBearerToken(): string | undefined {
    const t = process.env.ADMIN_WEB_TOKEN;
    return t && t.length > 0 ? t : undefined;
}

function getLoginCreds(): { user: string; pass: string } | null {
    const user = process.env.ADMIN_WEB_USER?.trim();
    const pass = process.env.ADMIN_WEB_PASSWORD;
    if (user && pass !== undefined && pass.length > 0) {
        return { user, pass };
    }
    return null;
}

function adminAuthConfigured(): boolean {
    return getLoginCreds() !== null || getLegacyBearerToken() !== undefined;
}

function parseBearer(req: IncomingMessage): string | null {
    const h = req.headers.authorization;
    if (!h || !h.startsWith('Bearer ')) return null;
    return h.slice(7).trim() || null;
}

function safeComparePassword(a: string, b: string): boolean {
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
}

/** Lets the admin UI work when opened from `file://` (or another origin) while calling the API on localhost. */
function corsHeaders(): Record<string, string> {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    };
}

function sendJson(res: ServerResponse, code: number, body: unknown): void {
    const data = JSON.stringify(body);
    res.writeHead(code, {
        ...corsHeaders(),
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(data),
    });
    res.end(data);
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        let total = 0;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_BODY) {
                reject(new Error('Body too large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        req.on('error', reject);
    });
}

function loadAdminHtml(): string {
    const path = join(process.cwd(), 'public', 'admin.html');
    if (existsSync(path)) {
        return readFileSync(path, 'utf-8');
    }
    return '<!DOCTYPE html><html><body><p>Missing public/admin.html</p></body></html>';
}

function readPackageVersion(): string {
    try {
        const p = join(process.cwd(), 'package.json');
        const j = JSON.parse(readFileSync(p, 'utf-8')) as { version?: string };
        return j.version ?? '0.0.0';
    } catch {
        return '0.0.0';
    }
}

function readRoleMappingsData(): unknown {
    const p = join(process.cwd(), 'data', 'roleMappings.json');
    if (!existsSync(p)) {
        return null;
    }
    return JSON.parse(readFileSync(p, 'utf-8')) as unknown;
}

/**
 * HTTP admin UI. Configure either:
 * - `ADMIN_WEB_USER` + `ADMIN_WEB_PASSWORD` (recommended), or
 * - `ADMIN_WEB_TOKEN` (legacy static bearer).
 * Sessions are issued on login and accepted as `Authorization: Bearer <session>`.
 */
export function startAdminServer(client: CustomClient): void {
    if (!adminAuthConfigured()) {
        console.log('[Admin] Web UI disabled: set ADMIN_WEB_USER + ADMIN_WEB_PASSWORD, or ADMIN_WEB_TOKEN in .env.');
        return;
    }

    const legacyToken = getLegacyBearerToken();
    const loginCreds = getLoginCreds();
    const sessions = new Map<string, number>();

    function pruneSessions(): void {
        const now = Date.now();
        for (const [k, exp] of sessions) {
            if (exp <= now) sessions.delete(k);
        }
    }

    function createSession(): string {
        pruneSessions();
        const t = randomBytes(32).toString('hex');
        sessions.set(t, Date.now() + SESSION_MS);
        return t;
    }

    function sessionValid(token: string): boolean {
        pruneSessions();
        const exp = sessions.get(token);
        return exp !== undefined && exp > Date.now();
    }

    function isAuthorized(req: IncomingMessage): boolean {
        const b = parseBearer(req);
        if (!b) return false;
        if (legacyToken !== undefined && b === legacyToken) return true;
        return sessionValid(b);
    }

    const host = process.env.ADMIN_WEB_HOST ?? '127.0.0.1';
    const port = Number(process.env.ADMIN_WEB_PORT ?? '3099');
    const html = loadAdminHtml();
    const pkgVersion = readPackageVersion();

    const server = createServer(async (req, res) => {
        try {
            const rawUrl = req.url ?? '/';
            const reqUrl = new URL(rawUrl, 'http://localhost');

            if (req.method === 'OPTIONS') {
                res.writeHead(204, corsHeaders());
                res.end();
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/favicon.ico') {
                res.writeHead(204, { ...corsHeaders() });
                res.end();
                return;
            }

            if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html')) {
                res.writeHead(200, {
                    ...corsHeaders(),
                    'Content-Type': 'text/html; charset=utf-8',
                });
                res.end(html);
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/auth/method') {
                sendJson(res, 200, {
                    loginEnabled: loginCreds !== null,
                    legacyTokenEnabled: legacyToken !== undefined,
                });
                return;
            }

            if (req.method === 'POST' && reqUrl.pathname === '/api/login') {
                if (!loginCreds) {
                    sendJson(res, 400, { error: 'Username/password login is not configured on the server.' });
                    return;
                }
                const raw = await readBody(req);
                let parsed: unknown;
                try {
                    parsed = JSON.parse(raw) as unknown;
                } catch {
                    sendJson(res, 400, { error: 'Invalid JSON' });
                    return;
                }
                const body = parsed as { username?: unknown; password?: unknown };
                const u = typeof body.username === 'string' ? body.username.trim() : '';
                const p = typeof body.password === 'string' ? body.password : '';
                if (u !== loginCreds.user || !safeComparePassword(p, loginCreds.pass)) {
                    sendJson(res, 401, { error: 'Invalid username or password' });
                    return;
                }
                const sessionToken = createSession();
                sendJson(res, 200, {
                    sessionToken,
                    expiresInSec: Math.floor(SESSION_MS / 1000),
                });
                return;
            }

            if (!isAuthorized(req)) {
                sendJson(res, 401, { error: 'Unauthorized' });
                return;
            }

            if (req.method === 'POST' && reqUrl.pathname === '/api/logout') {
                const b = parseBearer(req);
                if (b && sessions.has(b)) sessions.delete(b);
                sendJson(res, 200, { ok: true });
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/settings') {
                sendJson(res, 200, ConfigLoader.readBotSettingsForAdmin());
                return;
            }

            if (req.method === 'PUT' && reqUrl.pathname === '/api/settings') {
                const raw = await readBody(req);
                let parsed: unknown;
                try {
                    parsed = JSON.parse(raw) as unknown;
                } catch {
                    sendJson(res, 400, { error: 'Invalid JSON' });
                    return;
                }
                try {
                    ConfigLoader.saveBotSettings(parsed as IBotSettings);
                    client.reloadRuntimeConfig();
                    sendJson(res, 200, { ok: true });
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    sendJson(res, 400, { error: msg });
                }
                return;
            }

            if (req.method === 'POST' && reqUrl.pathname === '/api/config/reload') {
                ConfigLoader.reloadFromDisk();
                client.reloadRuntimeConfig();
                sendJson(res, 200, { ok: true });
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/status') {
                const mem = process.memoryUsage();
                sendJson(res, 200, {
                    uptimeSec: Math.floor(process.uptime()),
                    nodeVersion: process.version,
                    packageVersion: pkgVersion,
                    memory: {
                        rss: mem.rss,
                        heapUsed: mem.heapUsed,
                        heapTotal: mem.heapTotal,
                    },
                    discord: {
                        ready: client.isReady(),
                        tag: client.user?.tag ?? null,
                        userId: client.user?.id ?? null,
                        guildCount: client.guilds.cache.size,
                        pingMs: client.isReady() ? client.ws.ping : null,
                    },
                });
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/logs/files') {
                sendJson(res, 200, { files: Logger.listLogFiles(), currentPath: Logger.getLogFilePath() ?? null });
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/logs/tail') {
                const file = reqUrl.searchParams.get('file');
                const linesRaw = reqUrl.searchParams.get('lines') ?? '400';
                const lines = Math.min(10_000, Math.max(1, parseInt(linesRaw, 10) || 400));
                if (!file) {
                    sendJson(res, 400, { error: 'Missing file query parameter' });
                    return;
                }
                try {
                    const result = Logger.readLogTail(file, lines);
                    sendJson(res, 200, {
                        fileName: file.split(/[/\\]/).pop(),
                        ...result,
                    });
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    sendJson(res, 400, { error: msg });
                }
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/logs/download') {
                const file = reqUrl.searchParams.get('file');
                if (!file) {
                    sendJson(res, 400, { error: 'Missing file query parameter' });
                    return;
                }
                try {
                    const buf = Logger.readLogFileForDownload(file);
                    const name = file.split(/[/\\]/).pop() ?? 'log.txt';
                    res.writeHead(200, {
                        ...corsHeaders(),
                        'Content-Type': 'text/plain; charset=utf-8',
                        'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"`,
                        'Content-Length': buf.length,
                    });
                    res.end(buf);
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    sendJson(res, 400, { error: msg });
                }
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/data/role-mappings') {
                const data = readRoleMappingsData();
                if (data === null) {
                    sendJson(res, 200, {
                        data: {
                            assignments: {},
                            ranks: {},
                            mos: {},
                            trainedMOS: {},
                            sshops: {},
                        },
                    });
                    return;
                }
                sendJson(res, 200, { data });
                return;
            }

            if (req.method === 'PUT' && reqUrl.pathname === '/api/data/role-mappings') {
                const raw = await readBody(req);
                let parsed: unknown;
                try {
                    parsed = JSON.parse(raw) as unknown;
                } catch {
                    sendJson(res, 400, { error: 'Invalid JSON' });
                    return;
                }
                try {
                    ConfigLoader.saveRoleMappings(parsed);
                    client.reloadRuntimeConfig();
                    sendJson(res, 200, { ok: true });
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    sendJson(res, 400, { error: msg });
                }
                return;
            }

            sendJson(res, 404, { error: 'Not found' });
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            sendJson(res, 500, { error: msg });
        }
    });

    server.listen(port, host, () => {
        console.log(`[Admin] Web UI: http://${host}:${port}/`);
        if (loginCreds) {
            console.log('[Admin] Sign in with ADMIN_WEB_USER / ADMIN_WEB_PASSWORD (not your Discord bot token).');
        }
        if (legacyToken) {
            console.log('[Admin] Legacy ADMIN_WEB_TOKEN bearer is also accepted.');
        }
    });
}
