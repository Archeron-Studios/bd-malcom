import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { readFileSync, existsSync } from 'fs';
import { ConfigLoader } from '../base/classes/ConfigLoader.js';
import { dataPath, packagePath } from '../base/lib/paths.js';
import { buildControlStatus, writeStatusFile } from '../base/lib/statusFile.js';
import { Logger } from '../base/classes/Logger.js';
import type CustomClient from '../base/classes/CustomClient.js';
import type { IBotSettings } from '../base/interfaces/iConfig.js';
import { LeaverDischargeService, parseDepartureType } from '../base/classes/LeaverDischargeService.js';
import {
    deliverTrainingDm,
    deliverTrainingNotice,
    parseTrainingDm,
    parseTrainingNoticeId,
    resolveS3Channel,
} from '../base/lib/trainingRequests.js';

const MAX_BODY = 64_000;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function getLegacyBearerToken(): string | undefined {
    const t = process.env.ADMIN_WEB_TOKEN;
    return t && t.length > 0 ? t : undefined;
}

function parseCommaList(value: string | undefined): string[] {
    return (value ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x.length > 0);
}

function getLoginCreds(): { user: string; pass: string } | null {
    const user = process.env.ADMIN_WEB_USER?.trim();
    const pass = process.env.ADMIN_WEB_PASSWORD;
    if (user && pass !== undefined && pass.length > 0) {
        return { user, pass };
    }
    return null;
}

function getDiscordOAuthConfig(): { clientId: string; clientSecret: string; redirectUri: string } | null {
    const clientId = (process.env.ADMIN_WEB_DISCORD_OAUTH_CLIENT_ID ?? process.env.BD_DISCORD_CLIENTID ?? '').trim();
    const clientSecret = (process.env.ADMIN_WEB_DISCORD_OAUTH_CLIENT_SECRET ?? '').trim();
    const redirectUri = (process.env.ADMIN_WEB_DISCORD_OAUTH_REDIRECT_URI ?? '').trim();
    if (!clientId || !clientSecret || !redirectUri) {
        return null;
    }
    return { clientId, clientSecret, redirectUri };
}

function adminAuthConfigured(): boolean {
    return getLoginCreds() !== null || getLegacyBearerToken() !== undefined || getDiscordOAuthConfig() !== null;
}

function sanitizeReturnTo(value: string | null, fallback: string): string {
    if (!value) return fallback;
    if (value.startsWith('/')) return value;
    try {
        const u = new URL(value);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
            return u.toString();
        }
    } catch {
        // noop
    }
    return fallback;
}

function sendHtml(res: ServerResponse, code: number, html: string): void {
    res.writeHead(code, {
        ...corsHeaders(),
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
    });
    res.end(html);
}

function parseBearer(req: IncomingMessage): string | null {
    const h = req.headers.authorization;
    if (!h || !h.startsWith('Bearer ')) return null;
    return h.slice(7).trim() || null;
}

/** SHA-256 digests are fixed length, so this compare does not leak the secret's length. */
function safeEqualString(a: string, b: string): boolean {
    const left = createHash('sha256').update(a, 'utf8').digest();
    const right = createHash('sha256').update(b, 'utf8').digest();
    return timingSafeEqual(left, right);
}

function getTrainingNotifyToken(): string | undefined {
    const t = process.env.TRAINING_NOTIFY_TOKEN?.trim();
    return t && t.length > 0 ? t : undefined;
}

function isTrainingNotifyAuthorized(req: IncomingMessage): boolean {
    const token = getTrainingNotifyToken();
    const bearer = parseBearer(req);
    if (!token || !bearer) return false;
    return safeEqualString(bearer, token);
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
    const path = packagePath('public', 'admin.html');
    if (existsSync(path)) {
        return readFileSync(path, 'utf-8');
    }
    return '<!DOCTYPE html><html><body><p>Missing public/admin.html</p></body></html>';
}

function readPackageVersion(): string {
    try {
        const p = packagePath('package.json');
        const j = JSON.parse(readFileSync(p, 'utf-8')) as { version?: string };
        return j.version ?? '0.0.0';
    } catch {
        return '0.0.0';
    }
}

function readRoleMappingsData(): unknown {
    const p = dataPath('roleMappings.json');
    if (!existsSync(p)) {
        return null;
    }
    return JSON.parse(readFileSync(p, 'utf-8')) as unknown;
}

function isControlAuthorized(req: IncomingMessage): boolean {
    const token = ConfigLoader.getRuntime().controlToken;
    const bearer = parseBearer(req);
    if (!token || !bearer) return false;
    return safeEqualString(bearer, token);
}

function parseOptionalGuildId(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || !/^\d{17,20}$/.test(value.trim())) {
        throw new Error('guildId must be a Discord guild id.');
    }
    return value.trim();
}

function managedWriteBlocked(res: ServerResponse): boolean {
    if (!ConfigLoader.isManaged()) return false;
    sendJson(res, 403, { error: 'Use the Archeron panel to change Malcom settings.' });
    return true;
}

async function applyLeaverAction(
    client: CustomClient,
    guildId: string | undefined,
    run: (guildId: string) => Promise<unknown>,
): Promise<{ status: number; body: unknown }> {
    const targets = guildId
        ? ConfigLoader.getEnabledBlackDaggerGuilds().filter((guild) => guild.id === guildId)
        : ConfigLoader.getEnabledBlackDaggerGuilds();
    if (targets.length === 0) {
        return { status: 409, body: { error: 'No enabled black-dagger guild is available.' } };
    }
    const results: unknown[] = [];
    for (const guild of targets) {
        results.push(await run(guild.id));
    }
    if (results.length === 1) {
        return { status: 200, body: results[0] };
    }
    return { status: 200, body: { results } };
}

/**
 * HTTP admin UI. Configure either:
 * - `ADMIN_WEB_DISCORD_OAUTH_CLIENT_SECRET` + `ADMIN_WEB_DISCORD_OAUTH_REDIRECT_URI` (recommended),
 * - `ADMIN_WEB_USER` + `ADMIN_WEB_PASSWORD` (recommended), or
 * - `ADMIN_WEB_TOKEN` (legacy static bearer).
 * Sessions are issued on login and accepted as `Authorization: Bearer <session>`.
 */
export function startAdminServer(client: CustomClient): void {
    const runtime = ConfigLoader.getRuntime();
    const managed = runtime.managed;
    if (!managed && !adminAuthConfigured()) {
        console.log('[Admin] Web UI disabled: configure Discord OAuth, ADMIN_WEB_USER/PASSWORD, or ADMIN_WEB_TOKEN in .env.');
        return;
    }

    const legacyToken = getLegacyBearerToken();
    const loginCreds = getLoginCreds();
    const discordOAuth = getDiscordOAuthConfig();
    const sessions = new Map<string, { expiresAt: number; userId?: string; userTag?: string; avatarUrl?: string }>();
    const oauthStates = new Map<string, { expiresAt: number; returnTo: string }>();

    function pruneSessions(): void {
        const now = Date.now();
        for (const [k, v] of sessions) {
            if (v.expiresAt <= now) sessions.delete(k);
        }
        for (const [k, v] of oauthStates) {
            if (v.expiresAt <= now) oauthStates.delete(k);
        }
    }

    function createSession(user?: { userId: string; userTag: string; avatarUrl?: string }): string {
        pruneSessions();
        const t = randomBytes(32).toString('hex');
        const session: { expiresAt: number; userId?: string; userTag?: string; avatarUrl?: string } = {
            expiresAt: Date.now() + SESSION_MS,
        };
        if (user) {
            session.userId = user.userId;
            session.userTag = user.userTag;
            if (user.avatarUrl) {
                session.avatarUrl = user.avatarUrl;
            }
        }
        sessions.set(t, session);
        return t;
    }

    function sessionValid(token: string): boolean {
        pruneSessions();
        const session = sessions.get(token);
        return session !== undefined && session.expiresAt > Date.now();
    }

    function isAuthorized(req: IncomingMessage): boolean {
        const b = parseBearer(req);
        if (!b) return false;
        if (legacyToken !== undefined && safeEqualString(b, legacyToken)) return true;
        return sessionValid(b);
    }

    async function exchangeDiscordCode(code: string): Promise<string> {
        if (!discordOAuth) throw new Error('Discord OAuth is not configured');
        const body = new URLSearchParams({
            client_id: discordOAuth.clientId,
            client_secret: discordOAuth.clientSecret,
            grant_type: 'authorization_code',
            code,
            redirect_uri: discordOAuth.redirectUri,
        });
        const res = await fetch('https://discord.com/api/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
        });
        const json = await res.json() as { access_token?: string; error_description?: string };
        if (!res.ok || !json.access_token) {
            throw new Error(json.error_description ?? 'Failed to exchange Discord OAuth code');
        }
        return json.access_token;
    }

    async function fetchDiscordUser(accessToken: string): Promise<{ id: string; username: string; discriminator: string; avatar: string | null }> {
        const res = await fetch('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        const json = await res.json() as { id?: string; username?: string; discriminator?: string; avatar?: string | null };
        if (!res.ok || !json.id || !json.username) {
            throw new Error('Failed to fetch Discord user');
        }
        return {
            id: json.id,
            username: json.username,
            discriminator: json.discriminator ?? '0',
            avatar: typeof json.avatar === 'string' ? json.avatar : null,
        };
    }

    async function userAllowedForAdmin(discordUserId: string): Promise<boolean> {
        const cfg = ConfigLoader.getConfig();
        const roleIds = parseCommaList(process.env.ADMIN_WEB_ALLOWED_ROLE_IDS);
        const requiredRoleIds = roleIds.length > 0 ? roleIds : cfg.permissions.mainOpAdminRoleIds;
        const guild = await client.guilds.fetch(cfg.guildId);
        const member = await guild.members.fetch(discordUserId);
        if (requiredRoleIds.length === 0) {
            console.warn('[Admin] Discord OAuth denied: set ADMIN_WEB_ALLOWED_ROLE_IDS or permissions.mainOpAdminRoleIds.');
            return false;
        }
        return requiredRoleIds.some((roleId) => member.roles.cache.has(roleId));
    }

    const host = managed ? runtime.controlHost : (process.env.ADMIN_WEB_HOST ?? '127.0.0.1');
    const port = managed ? runtime.controlPort : Number(process.env.ADMIN_WEB_PORT ?? '3099');
    if (managed && (host === '0.0.0.0' || host === '::')) {
        throw new Error('Managed mode cannot bind 0.0.0.0. Use 127.0.0.1.');
    }
    const html = loadAdminHtml();
    const pkgVersion = readPackageVersion();
    const serveAdminUi = !managed || runtime.adminEnabled;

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
                if (!serveAdminUi) {
                    sendJson(res, 404, { error: 'Admin UI is disabled. Use the Archeron panel.' });
                    return;
                }
                res.writeHead(200, {
                    ...corsHeaders(),
                    'Content-Type': 'text/html; charset=utf-8',
                });
                res.end(html);
                return;
            }

            if (managed && reqUrl.pathname.startsWith('/control/')) {
                if (!isControlAuthorized(req)) {
                    sendJson(res, 401, { error: 'Unauthorized' });
                    return;
                }
                if (req.method === 'GET' && reqUrl.pathname === '/control/health') {
                    sendJson(res, 200, {
                        ok: true,
                        ready: client.isReady(),
                        discordReady: client.isReady(),
                    });
                    return;
                }
                if (req.method === 'GET' && reqUrl.pathname === '/control/status') {
                    sendJson(res, 200, buildControlStatus(client, client.isReady()));
                    return;
                }
                if (req.method === 'POST' && reqUrl.pathname === '/control/reload') {
                    const reloaded = ConfigLoader.reloadFromDisk();
                    if (reloaded.credentialsChanged) {
                        sendJson(res, 200, { ok: true, restartRequired: true });
                        setTimeout(() => process.exit(1), 50);
                        return;
                    }
                    client.reloadRuntimeConfig();
                    writeStatusFile(client, client.isReady());
                    sendJson(res, 200, { ok: true, restartRequired: false });
                    return;
                }
                if (req.method === 'POST' && reqUrl.pathname === '/control/guilds/leave') {
                    const raw = await readBody(req);
                    let parsed: unknown;
                    try {
                        parsed = JSON.parse(raw) as unknown;
                    } catch {
                        sendJson(res, 400, { error: 'Invalid JSON' });
                        return;
                    }
                    const guildId = typeof (parsed as { guildId?: unknown }).guildId === 'string'
                        ? (parsed as { guildId: string }).guildId.trim()
                        : '';
                    if (!/^\d{17,20}$/.test(guildId)) {
                        sendJson(res, 400, { error: 'guildId must be a Discord guild id.' });
                        return;
                    }
                    try {
                        const guild = await client.guilds.fetch(guildId);
                        await guild.leave();
                        writeStatusFile(client, client.isReady());
                        sendJson(res, 200, { ok: true, guildId });
                    } catch (e) {
                        const msg = e instanceof Error ? e.message : String(e);
                        sendJson(res, 404, { error: msg });
                    }
                    return;
                }
                sendJson(res, 404, { error: 'Not found' });
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/auth/method') {
                sendJson(res, 200, {
                    loginEnabled: loginCreds !== null,
                    legacyTokenEnabled: legacyToken !== undefined,
                    discordOauthEnabled: discordOAuth !== null,
                });
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/auth/discord/start') {
                if (!discordOAuth) {
                    sendJson(res, 400, { error: 'Discord OAuth is not configured on the server.' });
                    return;
                }
                const state = randomBytes(16).toString('hex');
                const fallbackReturnTo = '/';
                const returnTo = sanitizeReturnTo(reqUrl.searchParams.get('returnTo'), fallbackReturnTo);
                oauthStates.set(state, { expiresAt: Date.now() + OAUTH_STATE_TTL_MS, returnTo });
                const auth = new URL('https://discord.com/oauth2/authorize');
                auth.searchParams.set('client_id', discordOAuth.clientId);
                auth.searchParams.set('response_type', 'code');
                auth.searchParams.set('redirect_uri', discordOAuth.redirectUri);
                auth.searchParams.set('scope', 'identify');
                auth.searchParams.set('state', state);
                res.writeHead(302, { Location: auth.toString() });
                res.end();
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/auth/discord/callback') {
                if (!discordOAuth) {
                    sendJson(res, 400, { error: 'Discord OAuth is not configured on the server.' });
                    return;
                }
                pruneSessions();
                const state = reqUrl.searchParams.get('state') ?? '';
                const code = reqUrl.searchParams.get('code') ?? '';
                const stateInfo = oauthStates.get(state);
                oauthStates.delete(state);
                if (!stateInfo || !code) {
                    sendHtml(res, 400, '<!doctype html><html><body><h3>Discord sign-in failed.</h3><p>Invalid or expired OAuth state.</p></body></html>');
                    return;
                }
                try {
                    const accessToken = await exchangeDiscordCode(code);
                    const user = await fetchDiscordUser(accessToken);
                    const allowed = await userAllowedForAdmin(user.id);
                    if (!allowed) {
                        sendHtml(res, 403, '<!doctype html><html><body><h3>Access denied.</h3><p>Your Discord account is not allowed to access this admin portal.</p></body></html>');
                        return;
                    }
                    const tag = user.discriminator === '0' ? user.username : `${user.username}#${user.discriminator}`;
                    const avatarUrl = user.avatar
                        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
                        : undefined;
                    const sessionUser: { userId: string; userTag: string; avatarUrl?: string } = {
                        userId: user.id,
                        userTag: tag,
                    };
                    if (avatarUrl) {
                        sessionUser.avatarUrl = avatarUrl;
                    }
                    const sessionToken = createSession(sessionUser);
                    const sep = stateInfo.returnTo.includes('?') ? '&' : '?';
                    const redirectTo = `${stateInfo.returnTo}${sep}sessionToken=${encodeURIComponent(sessionToken)}&auth=ok`;
                    res.writeHead(302, { Location: redirectTo });
                    res.end();
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    sendHtml(res, 500, `<!doctype html><html><body><h3>Discord sign-in failed.</h3><p>${msg}</p></body></html>`);
                }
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
                if (!safeEqualString(u, loginCreds.user) || !safeEqualString(p, loginCreds.pass)) {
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

            // Training notify uses its own secret. It stays off the admin session so a site
            // credential cannot discharge leavers, change settings, or download logs.
            // The admin UI itself stays on localhost until the cloud move.
            if (req.method === 'POST' && reqUrl.pathname === '/api/training/notify') {
                if (managed) {
                    if (!isControlAuthorized(req)) {
                        sendJson(res, 401, { error: 'Unauthorized' });
                        return;
                    }
                } else {
                if (!getTrainingNotifyToken()) {
                    sendJson(res, 503, { error: 'Training notify is not configured.' });
                    return;
                }
                if (!isTrainingNotifyAuthorized(req)) {
                    sendJson(res, 401, { error: 'Unauthorized' });
                    return;
                }
                }
                if (!client.isReady()) {
                    sendJson(res, 503, { error: 'Bot is not connected to Discord yet.' });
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
                const noticeId = parseTrainingNoticeId(parsed);
                if (!noticeId.ok) {
                    sendJson(res, 400, { error: noticeId.error });
                    return;
                }
                let guildId: string | undefined;
                try {
                    guildId = parseOptionalGuildId((parsed as { guildId?: unknown }).guildId);
                } catch (e) {
                    sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
                    return;
                }
                const targets = guildId
                    ? ConfigLoader.getEnabledBlackDaggerGuilds().filter((guild) => guild.id === guildId)
                    : ConfigLoader.getEnabledBlackDaggerGuilds();
                if (targets.length === 0) {
                    sendJson(res, 409, { error: 'No enabled black-dagger guild is available.' });
                    return;
                }
                try {
                    const results: Array<{ ok: true; duplicate: boolean; guildId: string }> = [];
                    for (const guild of targets) {
                        const channel = await resolveS3Channel(client, guild.id);
                        if (!channel) {
                            sendJson(res, 503, { error: 'S3-training channel is not available.' });
                            return;
                        }
                        const delivery = await deliverTrainingNotice(channel, noticeId.id);
                        if (delivery === 'missing') {
                            sendJson(res, 404, { error: 'Training request was not found.' });
                            return;
                        }
                        results.push({ ok: true, duplicate: delivery === 'duplicate', guildId: guild.id });
                    }
                    if (results.length === 1) {
                        sendJson(res, 200, { ok: true, duplicate: results[0]!.duplicate });
                        return;
                    }
                    sendJson(res, 200, { results });
                } catch (e) {
                    Logger.logError('TrainingRequest', e);
                    sendJson(res, 502, { error: 'Could not post the training notice.' });
                }
                return;
            }

            // Same narrow token as the channel ping. This only DMs the message text.
            if (req.method === 'POST' && reqUrl.pathname === '/api/training/dm') {
                if (managed) {
                    if (!isControlAuthorized(req)) {
                        sendJson(res, 401, { error: 'Unauthorized' });
                        return;
                    }
                } else {
                if (!getTrainingNotifyToken()) {
                    sendJson(res, 503, { error: 'Training notify is not configured.' });
                    return;
                }
                if (!isTrainingNotifyAuthorized(req)) {
                    sendJson(res, 401, { error: 'Unauthorized' });
                    return;
                }
                }
                if (!client.isReady()) {
                    sendJson(res, 503, { error: 'Bot is not connected to Discord yet.' });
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
                const dm = parseTrainingDm(parsed);
                if (!dm.ok) {
                    sendJson(res, 400, { error: dm.error });
                    return;
                }
                try {
                    const delivery = await deliverTrainingDm(client, dm.discordId, dm.content);
                    if (delivery === 'missing') {
                        sendJson(res, 404, { error: 'Discord user was not found.' });
                        return;
                    }
                    sendJson(res, 200, { ok: true, delivered: delivery === 'sent' });
                } catch (e) {
                    Logger.logError('TrainingRequest', e);
                    sendJson(res, 502, { error: 'Could not send the training message.' });
                }
                return;
            }

            if (req.method === 'POST' && (reqUrl.pathname === '/api/leaver/discharge' || reqUrl.pathname === '/api/leaver/restore')) {
                const actionAuthorized = managed ? isControlAuthorized(req) : isAuthorized(req);
                if (!actionAuthorized) {
                    sendJson(res, 401, { error: 'Unauthorized' });
                    return;
                }
                if (!client.isReady()) {
                    sendJson(res, 503, { error: 'Bot is not connected to Discord yet.' });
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
                const body = parsed as { discordId?: unknown; playerName?: unknown; departureType?: unknown; guildId?: unknown };
                const discordId = typeof body.discordId === 'string' ? body.discordId.trim() : '';
                if (!/^\d{17,20}$/.test(discordId)) {
                    sendJson(res, 400, { error: 'discordId must be a Discord user id.' });
                    return;
                }
                const playerName = typeof body.playerName === 'string' ? body.playerName : undefined;
                let guildId: string | undefined;
                try {
                    guildId = parseOptionalGuildId(body.guildId);
                } catch (e) {
                    sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
                    return;
                }
                const departureType = reqUrl.pathname.endsWith('/discharge') ? parseDepartureType(body.departureType) : null;
                if (reqUrl.pathname.endsWith('/discharge') && body.departureType !== undefined && departureType === null) {
                    sendJson(res, 400, { error: 'departureType must be graceful, recruit_release, or removal.' });
                    return;
                }
                try {
                    const applied = await applyLeaverAction(client, guildId, async (targetGuildId) => {
                        const guildConfig = ConfigLoader.configForGuild(targetGuildId);
                        if (!guildConfig) {
                            throw new Error('Guild is not enabled.');
                        }
                        const guild = await client.guilds.fetch(targetGuildId);
                        const service = new LeaverDischargeService(
                            guild,
                            guildConfig.roleMappings,
                            guildConfig.nicknameSync,
                        );
                        if (reqUrl.pathname.endsWith('/restore')) {
                            return service.restore({
                                discordId,
                                ...(playerName === undefined ? {} : { playerName }),
                            });
                        }
                        return service.discharge({
                            discordId,
                            ...(playerName === undefined ? {} : { playerName }),
                            ...(departureType === null ? {} : { departureType }),
                        });
                    });
                    sendJson(res, applied.status, applied.body);
                } catch (e) {
                    const code = e && typeof e === 'object' && 'code' in e ? (e as { code?: unknown }).code : undefined;
                    const msg = e instanceof Error ? e.message : String(e);
                    if (code === 10007 || /unknown member/i.test(msg)) {
                        sendJson(res, 404, { error: 'Member is not in the Discord server.' });
                        return;
                    }
                    Logger.logError(reqUrl.pathname.endsWith('/restore') ? 'LeaverRestore' : 'LeaverDischarge', e);
                    sendJson(res, 500, { error: msg });
                }
                return;
            }

            if (!managed && !isAuthorized(req)) {
                sendJson(res, 401, { error: 'Unauthorized' });
                return;
            }
            if (managed && !serveAdminUi) {
                sendJson(res, 404, { error: 'Not found' });
                return;
            }
            if (managed && !isAuthorized(req) && !isControlAuthorized(req)) {
                sendJson(res, 401, { error: 'Unauthorized' });
                return;
            }

            if (req.method === 'POST' && reqUrl.pathname === '/api/logout') {
                const b = parseBearer(req);
                if (b && sessions.has(b)) sessions.delete(b);
                sendJson(res, 200, { ok: true });
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/auth/session') {
                const bearer = parseBearer(req);
                if (!bearer) {
                    sendJson(res, 401, { error: 'Unauthorized' });
                    return;
                }
                if (legacyToken !== undefined && safeEqualString(bearer, legacyToken)) {
                    sendJson(res, 200, { authenticated: true, mode: 'legacy-token', user: null });
                    return;
                }
                const session = sessions.get(bearer);
                if (!session || session.expiresAt <= Date.now()) {
                    sendJson(res, 401, { error: 'Unauthorized' });
                    return;
                }
                sendJson(res, 200, {
                    authenticated: true,
                    mode: 'discord-oauth',
                    user: {
                        id: session.userId ?? null,
                        tag: session.userTag ?? null,
                        avatarUrl: session.avatarUrl ?? null,
                    },
                });
                return;
            }

            if (req.method === 'GET' && reqUrl.pathname === '/api/settings') {
                sendJson(res, 200, ConfigLoader.readBotSettingsForAdmin());
                return;
            }

            if (req.method === 'PUT' && reqUrl.pathname === '/api/settings') {
                if (managedWriteBlocked(res)) return;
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
                if (managedWriteBlocked(res)) return;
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
                            timezones: {},
                            websiteRoles: {},
                        },
                    });
                    return;
                }
                sendJson(res, 200, { data });
                return;
            }

            if (req.method === 'PUT' && reqUrl.pathname === '/api/data/role-mappings') {
                if (managedWriteBlocked(res)) return;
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
        console.log(`[Admin] HTTP listening on http://${host}:${port}/`);
        if (managed) {
            console.log('[Admin] Managed mode control API is enabled on localhost.');
        }
        if (!managed && discordOAuth) {
            console.log('[Admin] Discord OAuth sign-in is enabled.');
        }
        if (!managed && loginCreds) {
            console.log('[Admin] Sign in with ADMIN_WEB_USER / ADMIN_WEB_PASSWORD (not your Discord bot token).');
        }
        if (!managed && legacyToken) {
            console.log('[Admin] Legacy ADMIN_WEB_TOKEN bearer is also accepted.');
        }
        if (managed) {
            console.log('[Admin] POST /api/training/notify, /api/training/dm, and leaver routes accept the control token.');
        } else if (getTrainingNotifyToken()) {
            console.log('[Admin] POST /api/training/notify and /api/training/dm accept TRAINING_NOTIFY_TOKEN only.');
        } else {
            console.log('[Admin] TRAINING_NOTIFY_TOKEN is unset. Website training pings are disabled.');
        }
    });
}
