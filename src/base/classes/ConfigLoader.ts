import type { IConfig, IRoleMappings, IBotSettings, INicknameSyncSettings, IHoneypotSettings } from '../interfaces/iConfig.js';
import type { GuildProfile, IAppRuntime, IGuildConfigEntry, IGuildsFile, IRuntimeFile } from '../interfaces/iRuntime.js';
import {
    DEFAULT_NICKNAME_SYNC_SETTINGS,
    DEFAULT_OP_IMAGE_URL,
    DEFAULT_HONEYPOT_SETTINGS,
    DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS,
    DEFAULT_SIGNUP_ANNOUNCEMENT_PING_ROLE_IDS,
} from '../interfaces/iConfig.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { dataPath, guildsJsonPath, runtimeJsonPath } from '../lib/paths.js';

function parseCommaList(value: string | undefined): string[] {
    return (value ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
}

const ROLE_SYNC_MIN_MINUTES = 5;
const ROLE_SYNC_MAX_MINUTES = 10_080; // 7 days

function clampRoleAutoSyncIntervalMinutes(n: number): number {
    if (!Number.isFinite(n)) return 60;
    const x = Math.floor(n);
    if (x < ROLE_SYNC_MIN_MINUTES) return ROLE_SYNC_MIN_MINUTES;
    if (x > ROLE_SYNC_MAX_MINUTES) return ROLE_SYNC_MAX_MINUTES;
    return x;
}

function defaultBotSettingsFromEnv(): IBotSettings {
    const envMin = parseInt(process.env.ROLE_AUTO_SYNC_INTERVAL_MINUTES ?? '', 10);
    return defaultBotSettings(Number.isFinite(envMin) ? envMin : 60, true);
}

function defaultBotSettings(roleAutoSyncIntervalMinutes = 60, fromEnv = false): IBotSettings {
    const envMin = roleAutoSyncIntervalMinutes;
    return {
        roleAutoSyncIntervalMinutes: clampRoleAutoSyncIntervalMinutes(
            Number.isFinite(envMin) ? envMin : 60,
        ),
        helloChannelId: fromEnv ? (process.env.HELLO_CHANNEL_ID ?? '489781584350674945') : '',
        channels: {
            s1: fromEnv ? (process.env.CHANNEL_S1 ?? '') : '',
            s2: fromEnv ? (process.env.CHANNEL_S2 ?? '') : '',
            s3: fromEnv ? (process.env.CHANNEL_S3 ?? '') : '',
            s4: fromEnv ? (process.env.CHANNEL_S4 ?? '') : '',
            s5: fromEnv ? (process.env.CHANNEL_S5 ?? '') : '',
            mainop: fromEnv ? (process.env.CHANNEL_MAINOP ?? '') : '',
            announcements: fromEnv ? (process.env.CHANNEL_ANNOUNCEMENTS ?? '') : '',
            announcementsEu: fromEnv ? (process.env.CHANNEL_ANNOUNCEMENTS_EU ?? '') : '',
            announcementsNa: fromEnv ? (process.env.CHANNEL_ANNOUNCEMENTS_NA ?? '') : '',
            loa: fromEnv ? (process.env.CHANNEL_LOA ?? '') : '',
            logs: fromEnv ? (process.env.CHANNEL_LOGS ?? '') : '',
            ticketCenter: fromEnv ? (process.env.CHANNEL_TICKET_CENTER ?? '') : '',
        },
        permissions: {
            mainOpAdminRoleIds: fromEnv ? parseCommaList(process.env.MAINOP_ADMIN_ROLE_IDS) : [],
            zeusRequiredRoleIds: fromEnv ? parseCommaList(process.env.ZEUS_REQUIRED_ROLE_IDS) : [],
            pboUploadRoleIds: [],
            bdcMemberRoleId: fromEnv ? (process.env.BDC_MEMBER_ROLE_ID ?? '') : '',
        },
        features: {
            operationCommandsEnabled: true,
            roleSyncEnabled: true,
            autoRoleSyncEnabled: true,
            scheduledMainOpPostsEnabled: true,
            honeypotEnabled: false,
        },
        honeypot: { ...DEFAULT_HONEYPOT_SETTINGS },
        nicknameSync: { ...DEFAULT_NICKNAME_SYNC_SETTINGS },
        operations: {
            defaultOpImageUrl: fromEnv
                ? (process.env.DEFAULT_OP_IMAGE_URL?.trim() || DEFAULT_OP_IMAGE_URL)
                : DEFAULT_OP_IMAGE_URL,
            signupAnnouncementPingRoleIds: { ...DEFAULT_SIGNUP_ANNOUNCEMENT_PING_ROLE_IDS },
            scheduledMainOpPostLeadHours: DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS,
        },
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyRoleMappings(): IRoleMappings {
    return { assignments: {}, ranks: {}, mos: {}, trainedMOS: {}, sshops: {}, timezones: {}, websiteRoles: {} };
}

function normalizeMappingValue(v: unknown): string | string[] | null {
    if (typeof v === 'string') {
        const t = v.trim();
        return t === '' ? null : t;
    }
    if (Array.isArray(v)) {
        const arr = v
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter((x) => x.length > 0);
        if (arr.length === 0) return null;
        if (arr.length === 1) return arr[0]!;
        return arr;
    }
    throw new Error('Each mapping value must be a string or array of strings');
}

function parseRecordMap(raw: unknown, fieldName: string): Record<string, string | string[]> {
    if (!isRecord(raw)) {
        throw new Error(`roleMappings.json: "${fieldName}" must be an object`);
    }
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(raw)) {
        const key = k.trim();
        if (!key) continue;
        const val = normalizeMappingValue(v);
        if (val === null) continue;
        out[key] = val;
    }
    return out;
}

/** Validates and normalizes persisted role mappings (admin UI + file load). */
function parseRoleMappingsJson(raw: unknown): IRoleMappings {
    if (!isRecord(raw)) {
        throw new Error('roleMappings.json must be a JSON object');
    }
    const assignments = parseRecordMap(raw.assignments ?? {}, 'assignments');
    const ranks = parseRecordMap(raw.ranks ?? {}, 'ranks');
    const mos = parseRecordMap(raw.mos ?? {}, 'mos');
    const trainedMOS = parseRecordMap(raw.trainedMOS ?? {}, 'trainedMOS');
    const sshops = parseRecordMap(raw.sshops ?? {}, 'sshops');
    const timezones = parseRecordMap(raw.timezones ?? {}, 'timezones');
    const websiteRoles = parseRecordMap(raw.websiteRoles ?? {}, 'websiteRoles');

    let defaultRoles: string[] = [];
    if (raw.defaultRoles !== undefined) {
        if (!Array.isArray(raw.defaultRoles)) {
            throw new Error('roleMappings.json: "defaultRoles" must be an array of strings');
        }
        defaultRoles = raw.defaultRoles
            .filter((x): x is string => typeof x === 'string')
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
    }

    const result: IRoleMappings = {
        assignments,
        ranks,
        mos,
        trainedMOS,
        sshops,
        timezones,
        websiteRoles,
    };
    if (defaultRoles.length > 0) {
        result.defaultRoles = defaultRoles;
    }
    return result;
}

function parseNicknameRankAbbrevOverrides(raw: unknown, fieldPath: string): Record<string, string> {
    if (raw === undefined || raw === null) {
        return {};
    }
    if (!isRecord(raw)) {
        throw new Error(`${fieldPath} must be an object of string rank labels to string abbreviations`);
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
        const key = k.trim();
        if (!key) continue;
        if (typeof v !== 'string') {
            throw new Error(`${fieldPath}: value for "${key}" must be a string`);
        }
        const val = v.trim();
        if (val.length > 0) {
            out[key] = val;
        }
    }
    return out;
}

function parseNicknameSync(raw: unknown): INicknameSyncSettings {
    if (!raw || !isRecord(raw)) {
        return { ...DEFAULT_NICKNAME_SYNC_SETTINGS };
    }
    const templateRaw = raw.nicknameTemplate;
    const template =
        typeof templateRaw === 'string' && templateRaw.trim().length > 0
            ? templateRaw.trim()
            : DEFAULT_NICKNAME_SYNC_SETTINGS.nicknameTemplate;
    const overrides = parseNicknameRankAbbrevOverrides(
        raw.nicknameRankAbbrevOverrides,
        'botSettings.json: nicknameSync.nicknameRankAbbrevOverrides',
    );
    return {
        nicknameTemplate: template,
        nicknameRankAbbrevOverrides: overrides,
    };
}

function parseRoleIdList(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((id) => (typeof id === 'string' ? id.trim() : '')).filter((id) => id.length > 0);
}

function parseSignupAnnouncementPingRoleIds(raw: unknown): IBotSettings['operations']['signupAnnouncementPingRoleIds'] {
    if (Array.isArray(raw)) {
        return {
            ...DEFAULT_SIGNUP_ANNOUNCEMENT_PING_ROLE_IDS,
            main: parseRoleIdList(raw),
        };
    }
    if (!isRecord(raw)) {
        return { ...DEFAULT_SIGNUP_ANNOUNCEMENT_PING_ROLE_IDS };
    }
    return {
        main: parseRoleIdList(raw.main),
        fun: parseRoleIdList(raw.fun),
        gamenight: parseRoleIdList(raw.gamenight),
    };
}

function clampScheduledMainOpPostLeadHours(hours: number): number {
    if (!Number.isFinite(hours)) return DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS;
    return Math.min(168, Math.max(1, Math.round(hours)));
}

function parseOperations(raw: unknown): IBotSettings['operations'] {
    const fallback = {
        defaultOpImageUrl: DEFAULT_OP_IMAGE_URL,
        signupAnnouncementPingRoleIds: { ...DEFAULT_SIGNUP_ANNOUNCEMENT_PING_ROLE_IDS },
        scheduledMainOpPostLeadHours: DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS,
    };
    if (!isRecord(raw)) return fallback;
    const url = typeof raw.defaultOpImageUrl === 'string' ? raw.defaultOpImageUrl.trim() : '';
    const leadRaw = raw.scheduledMainOpPostLeadHours;
    const scheduledMainOpPostLeadHours =
        typeof leadRaw === 'number'
            ? clampScheduledMainOpPostLeadHours(leadRaw)
            : DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS;
    return {
        defaultOpImageUrl: url || DEFAULT_OP_IMAGE_URL,
        signupAnnouncementPingRoleIds: parseSignupAnnouncementPingRoleIds(raw.signupAnnouncementPingRoleIds),
        scheduledMainOpPostLeadHours,
    };
}

function clampDeleteMessageSeconds(seconds: number): number {
    if (!Number.isFinite(seconds)) return DEFAULT_HONEYPOT_SETTINGS.deleteMessageSeconds;
    return Math.min(604_800, Math.max(0, Math.floor(seconds)));
}

function parseHoneypotAction(raw: unknown): IHoneypotSettings['action'] {
    if (raw === 'ban') return 'ban';
    return 'kick';
}

function parseHoneypot(raw: unknown): IBotSettings['honeypot'] {
    if (!isRecord(raw)) {
        return { ...DEFAULT_HONEYPOT_SETTINGS, channelIds: [], exemptRoleIds: [] };
    }
    const warningRaw = raw.warningMessage;
    const warningMessage =
        typeof warningRaw === 'string' && warningRaw.trim().length > 0
            ? warningRaw.trim()
            : DEFAULT_HONEYPOT_SETTINGS.warningMessage;
    const deleteRaw = raw.deleteMessageSeconds;
    const deleteMessageSeconds =
        typeof deleteRaw === 'number'
            ? clampDeleteMessageSeconds(deleteRaw)
            : DEFAULT_HONEYPOT_SETTINGS.deleteMessageSeconds;
    return {
        channelIds: parseRoleIdList(raw.channelIds),
        action: parseHoneypotAction(raw.action),
        logChannelId: typeof raw.logChannelId === 'string' ? raw.logChannelId.trim() : '',
        exemptRoleIds: parseRoleIdList(raw.exemptRoleIds),
        deleteMessageSeconds,
        dmUser: raw.dmUser !== false,
        postWarningMessage: raw.postWarningMessage !== false,
        warningMessage,
    };
}

function parseBotSettingsJson(raw: unknown, lenient = false): IBotSettings {
    if (!isRecord(raw)) {
        throw new Error('botSettings.json must be a JSON object');
    }
    if (lenient && (!isRecord(raw.channels) || !isRecord(raw.permissions))) {
        const merged = {
            ...defaultBotSettings(60, false),
            ...raw,
            channels: isRecord(raw.channels) ? raw.channels : defaultBotSettings(60, false).channels,
            permissions: isRecord(raw.permissions) ? raw.permissions : defaultBotSettings(60, false).permissions,
        };
        return parseBotSettingsJson(merged, false);
    }
    const ch = raw.channels;
    if (!isRecord(ch)) {
        throw new Error('botSettings.json: missing or invalid "channels"');
    }
    const perm = raw.permissions;
    if (!isRecord(perm)) {
        throw new Error('botSettings.json: missing or invalid "permissions"');
    }
    const mainOp = perm.mainOpAdminRoleIds ?? [];
    const zeus = perm.zeusRequiredRoleIds ?? [];
    if (!Array.isArray(mainOp) || !mainOp.every((id) => typeof id === 'string')) {
        throw new Error('botSettings.json: permissions.mainOpAdminRoleIds must be an array of strings');
    }
    if (!Array.isArray(zeus) || !zeus.every((id) => typeof id === 'string')) {
        throw new Error('botSettings.json: permissions.zeusRequiredRoleIds must be an array of strings');
    }
    const featureRecord = isRecord(raw.features) ? raw.features : {};
    const featureFlag = (key: string, fallback: boolean): boolean => {
        const v = featureRecord[key];
        if (v === undefined) return fallback;
        if (typeof v !== 'boolean') {
            throw new Error(`botSettings.json: features.${key} must be a boolean`);
        }
        return v;
    };
    const str = (k: string, obj: Record<string, unknown>): string =>
        typeof obj[k] === 'string' ? (obj[k] as string) : '';

    let roleAutoSyncIntervalMinutes = 60;
    const ras = raw.roleAutoSyncIntervalMinutes;
    if (ras !== undefined) {
        if (typeof ras !== 'number' || !Number.isInteger(ras)) {
            throw new Error('botSettings.json: roleAutoSyncIntervalMinutes must be an integer (minutes between auto syncs)');
        }
        roleAutoSyncIntervalMinutes = clampRoleAutoSyncIntervalMinutes(ras);
    }

    return {
        roleAutoSyncIntervalMinutes,
        helloChannelId: typeof raw.helloChannelId === 'string' ? raw.helloChannelId : '',
        channels: {
            s1: str('s1', ch),
            s2: str('s2', ch),
            s3: str('s3', ch),
            s4: str('s4', ch),
            s5: str('s5', ch),
            mainop: str('mainop', ch),
            announcements: str('announcements', ch),
            announcementsEu: str('announcementsEu', ch),
            announcementsNa: str('announcementsNa', ch),
            loa: str('loa', ch),
            logs: str('logs', ch),
            ticketCenter: str('ticketCenter', ch),
        },
        permissions: {
            mainOpAdminRoleIds: mainOp.map((id) => id.trim()).filter((id) => id.length > 0),
            zeusRequiredRoleIds: zeus.map((id) => id.trim()).filter((id) => id.length > 0),
            pboUploadRoleIds: parseRoleIdList(perm.pboUploadRoleIds),
            bdcMemberRoleId:
                typeof perm.bdcMemberRoleId === 'string' ? perm.bdcMemberRoleId.trim() : '',
        },
        features: {
            operationCommandsEnabled: featureFlag('operationCommandsEnabled', true),
            roleSyncEnabled: featureFlag('roleSyncEnabled', true),
            autoRoleSyncEnabled: featureFlag('autoRoleSyncEnabled', true),
            scheduledMainOpPostsEnabled: featureFlag('scheduledMainOpPostsEnabled', true),
            honeypotEnabled: featureFlag('honeypotEnabled', false),
        },
        honeypot: parseHoneypot(raw.honeypot),
        nicknameSync: parseNicknameSync(raw.nicknameSync),
        operations: parseOperations(raw.operations),
    };
}

function secretSet(value: string | null | undefined): boolean {
    return Boolean(value && value.trim().length > 0);
}

function readJsonFile(path: string): unknown {
    return JSON.parse(readFileSync(path, 'utf-8')) as unknown;
}

function parseRuntimeFile(raw: unknown): IRuntimeFile {
    if (!isRecord(raw)) {
        throw new Error('runtime.json must be a JSON object');
    }
    const managedBy = typeof raw.managedBy === 'string' ? raw.managedBy.trim() : '';
    const instanceId = typeof raw.instanceId === 'string' ? raw.instanceId.trim() : '';
    const discordToken = typeof raw.discordToken === 'string' ? raw.discordToken.trim() : '';
    const discordClientId = typeof raw.discordClientId === 'string' ? raw.discordClientId.trim() : '';
    const controlToken = typeof raw.controlToken === 'string' ? raw.controlToken.trim() : '';
    if (managedBy !== 'archeron') {
        throw new Error('runtime.json managedBy must be "archeron"');
    }
    if (!instanceId) throw new Error('runtime.json instanceId is required');
    if (!discordToken) throw new Error('runtime.json discordToken is required');
    if (!discordClientId) throw new Error('runtime.json discordClientId is required');
    if (!controlToken) throw new Error('runtime.json controlToken is required');

    const controlPortRaw = raw.controlPort;
    const controlPort =
        typeof controlPortRaw === 'number' && Number.isInteger(controlPortRaw) && controlPortRaw > 0
            ? controlPortRaw
            : 3099;
    const controlHost =
        typeof raw.controlHost === 'string' && raw.controlHost.trim()
            ? raw.controlHost.trim()
            : '127.0.0.1';

    const runtime: IRuntimeFile = {
        managedBy,
        instanceId,
        discordToken,
        discordClientId,
        controlToken,
        controlHost,
        controlPort,
        adminEnabled: raw.adminEnabled === true,
    };
    if (typeof raw.databaseUrl === 'string' && raw.databaseUrl.trim()) {
        runtime.databaseUrl = raw.databaseUrl.trim();
    }
    if (typeof raw.directUrl === 'string' && raw.directUrl.trim()) {
        runtime.directUrl = raw.directUrl.trim();
    }
    if (typeof raw.archeronPanelUrl === 'string' && raw.archeronPanelUrl.trim()) {
        runtime.archeronPanelUrl = raw.archeronPanelUrl.trim().replace(/\/+$/, '');
    }
    if (typeof raw.archeronApiKey === 'string' && raw.archeronApiKey.trim()) {
        runtime.archeronApiKey = raw.archeronApiKey.trim();
    }
    return runtime;
}

function parseGuildProfile(raw: unknown): GuildProfile {
    if (raw === 'managed') return 'managed';
    if (raw === 'black-dagger') return 'black-dagger';
    throw new Error('guilds.json: profile must be "black-dagger" or "managed"');
}

function parseGuildsFile(raw: unknown): IGuildsFile {
    if (!isRecord(raw)) {
        throw new Error('guilds.json must be a JSON object');
    }
    const leaveWhenRemoved = raw.leaveWhenRemoved !== false;
    if (!Array.isArray(raw.guilds)) {
        throw new Error('guilds.json: "guilds" must be an array');
    }
    const guilds: IGuildConfigEntry[] = [];
    for (const entry of raw.guilds) {
        if (!isRecord(entry)) {
            throw new Error('guilds.json: each guild must be an object');
        }
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        if (!/^\d{17,20}$/.test(id)) {
            throw new Error('guilds.json: guild id must be a Discord snowflake');
        }
        guilds.push({
            id,
            profile: parseGuildProfile(entry.profile),
            enabled: entry.enabled !== false,
            botSettings: parseBotSettingsJson(entry.botSettings ?? {}, true),
            roleMappings: parseRoleMappingsJson(entry.roleMappings ?? {}),
        });
    }
    return { leaveWhenRemoved, guilds };
}

function configFromGuild(token: string, clientId: string, guild: IGuildConfigEntry): IConfig {
    const bot = guild.botSettings;
    return {
        token,
        clientId,
        guildId: guild.id,
        roleAutoSyncIntervalMinutes: bot.roleAutoSyncIntervalMinutes,
        helloChannelId: bot.helloChannelId,
        channels: { ...bot.channels },
        permissions: {
            mainOpAdminRoleIds: [...bot.permissions.mainOpAdminRoleIds],
            zeusRequiredRoleIds: [...bot.permissions.zeusRequiredRoleIds],
            pboUploadRoleIds: [...bot.permissions.pboUploadRoleIds],
            bdcMemberRoleId: bot.permissions.bdcMemberRoleId,
        },
        features: {
            operationCommandsEnabled: bot.features.operationCommandsEnabled,
            roleSyncEnabled: bot.features.roleSyncEnabled,
            autoRoleSyncEnabled: bot.features.autoRoleSyncEnabled,
            scheduledMainOpPostsEnabled: bot.features.scheduledMainOpPostsEnabled,
            honeypotEnabled: bot.features.honeypotEnabled,
        },
        honeypot: {
            channelIds: [...bot.honeypot.channelIds],
            action: bot.honeypot.action,
            logChannelId: bot.honeypot.logChannelId,
            exemptRoleIds: [...bot.honeypot.exemptRoleIds],
            deleteMessageSeconds: bot.honeypot.deleteMessageSeconds,
            dmUser: bot.honeypot.dmUser,
            postWarningMessage: bot.honeypot.postWarningMessage,
            warningMessage: bot.honeypot.warningMessage,
        },
        nicknameSync: {
            nicknameTemplate: bot.nicknameSync.nicknameTemplate,
            nicknameRankAbbrevOverrides: { ...bot.nicknameSync.nicknameRankAbbrevOverrides },
        },
        operations: {
            defaultOpImageUrl: bot.operations.defaultOpImageUrl,
            signupAnnouncementPingRoleIds: {
                main: [...bot.operations.signupAnnouncementPingRoleIds.main],
                fun: [...bot.operations.signupAnnouncementPingRoleIds.fun],
                gamenight: [...bot.operations.signupAnnouncementPingRoleIds.gamenight],
            },
            scheduledMainOpPostLeadHours: bot.operations.scheduledMainOpPostLeadHours,
        },
        roleMappings: guild.roleMappings,
    };
}

export class ConfigLoader {
    private static cached: IConfig | null = null;
    private static runtime: IAppRuntime | null = null;

    private static getBotSettingsPath(): string {
        return dataPath('botSettings.json');
    }

    private static getRoleMappingsPath(): string {
        return dataPath('roleMappings.json');
    }

    private static loadRoleMappings(): IRoleMappings {
        const filePath = this.getRoleMappingsPath();
        try {
            if (!existsSync(filePath)) {
                console.warn('No roleMappings.json found, using empty mappings.');
                return emptyRoleMappings();
            }
            const raw = readFileSync(filePath, 'utf-8');
            return parseRoleMappingsJson(JSON.parse(raw) as unknown);
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            console.warn(`Failed to load roleMappings.json (${msg}), using empty mappings.`);
            return emptyRoleMappings();
        }
    }

    private static readOrCreateBotSettings(): IBotSettings {
        const filePath = this.getBotSettingsPath();
        const dir = dirname(filePath);
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        if (!existsSync(filePath)) {
            const initial = defaultBotSettingsFromEnv();
            writeFileSync(filePath, JSON.stringify(initial, null, 2), 'utf-8');
            console.log(`[Config] Created ${filePath} from environment defaults. Edit via admin UI or the file directly.`);
            return initial;
        }
        const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
        return parseBotSettingsJson(raw);
    }

    private static readSecretsFromEnv(): { token: string; clientId: string; guildId: string } {
        const token = process.env.BD_DISCORD_TOKEN;
        const clientId = process.env.BD_DISCORD_CLIENTID;
        const guildId = process.env.BD_GUILD_ID;

        if (!token) {
            throw new Error('BD_DISCORD_TOKEN environment variable is required');
        }
        if (!clientId) {
            throw new Error('BD_DISCORD_CLIENTID environment variable is required');
        }
        if (!guildId) {
            throw new Error('BD_GUILD_ID environment variable is required');
        }
        return { token, clientId, guildId };
    }

    private static detectManagedRuntime(): IRuntimeFile | null {
        const path = runtimeJsonPath();
        if (!existsSync(path)) return null;
        const raw = readJsonFile(path);
        if (!isRecord(raw) || raw.managedBy !== 'archeron') {
            return null;
        }
        return parseRuntimeFile(raw);
    }

    private static loadManagedGuilds(): IGuildsFile {
        const path = guildsJsonPath();
        if (!existsSync(path)) {
            console.warn('[Config] Managed mode is on, but data/guilds.json is missing. No guilds are enabled.');
            return { leaveWhenRemoved: true, guilds: [] };
        }
        return parseGuildsFile(readJsonFile(path));
    }

    private static applyManagedEnv(runtime: IRuntimeFile): void {
        if (runtime.databaseUrl) process.env.DATABASE_URL = runtime.databaseUrl;
        if (runtime.directUrl) process.env.DIRECT_URL = runtime.directUrl;
        else if (runtime.databaseUrl && !process.env.DIRECT_URL?.trim()) {
            process.env.DIRECT_URL = runtime.databaseUrl;
        }
        if (runtime.archeronPanelUrl) process.env.ARCHERON_PANEL_URL = runtime.archeronPanelUrl;
        if (runtime.archeronApiKey) process.env.ARCHERON_API_KEY = runtime.archeronApiKey;
    }

    private static buildManagedRuntime(file: IRuntimeFile): IAppRuntime {
        if (file.controlHost === '0.0.0.0' || file.controlHost === '::') {
            throw new Error('Managed mode cannot bind 0.0.0.0. Use 127.0.0.1.');
        }
        this.applyManagedEnv(file);
        const guildsFile = this.loadManagedGuilds();
        const databaseUrl = file.databaseUrl ?? process.env.DATABASE_URL?.trim() ?? null;
        const directUrl = file.directUrl ?? process.env.DIRECT_URL?.trim() ?? null;
        const needsDatabase = guildsFile.guilds.some((guild) => guild.enabled && guild.profile === 'black-dagger');
        if (needsDatabase && !databaseUrl) {
            throw new Error('databaseUrl is required when a black-dagger guild is enabled');
        }
        if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
        if (directUrl) process.env.DIRECT_URL = directUrl;

        console.log('[Config] Managed mode is on.');
        console.log(`[Config] Discord token set: ${secretSet(file.discordToken) ? 'yes' : 'no'}`);
        console.log(`[Config] Discord client id set: ${secretSet(file.discordClientId) ? 'yes' : 'no'}`);
        console.log(`[Config] Database URL set: ${secretSet(databaseUrl) ? 'yes' : 'no'}`);
        console.log(`[Config] Archeron API key set: ${secretSet(file.archeronApiKey ?? process.env.ARCHERON_API_KEY) ? 'yes' : 'no'}`);
        console.log(`[Config] Control token set: ${secretSet(file.controlToken) ? 'yes' : 'no'}`);

        return {
            managed: true,
            instanceId: file.instanceId,
            token: file.discordToken,
            clientId: file.discordClientId,
            databaseUrl,
            directUrl,
            archeronPanelUrl: file.archeronPanelUrl ?? process.env.ARCHERON_PANEL_URL?.trim() ?? null,
            archeronApiKey: file.archeronApiKey ?? process.env.ARCHERON_API_KEY?.trim() ?? null,
            controlHost: file.controlHost ?? '127.0.0.1',
            controlPort: file.controlPort ?? 3099,
            controlToken: file.controlToken,
            adminEnabled: file.adminEnabled === true,
            leaveWhenRemoved: guildsFile.leaveWhenRemoved,
            guilds: guildsFile.guilds,
        };
    }

    private static buildStandaloneRuntime(): IAppRuntime {
        const { token, clientId, guildId } = this.readSecretsFromEnv();
        const bot = this.readOrCreateBotSettings();
        return {
            managed: false,
            instanceId: null,
            token,
            clientId,
            databaseUrl: process.env.DATABASE_URL?.trim() ?? null,
            directUrl: process.env.DIRECT_URL?.trim() ?? null,
            archeronPanelUrl: process.env.ARCHERON_PANEL_URL?.trim() ?? null,
            archeronApiKey: process.env.ARCHERON_API_KEY?.trim() ?? null,
            controlHost: process.env.ADMIN_WEB_HOST ?? '127.0.0.1',
            controlPort: Number(process.env.ADMIN_WEB_PORT ?? '3099'),
            controlToken: null,
            adminEnabled: true,
            leaveWhenRemoved: false,
            guilds: [
                {
                    id: guildId,
                    profile: 'black-dagger',
                    enabled: true,
                    botSettings: bot,
                    roleMappings: this.loadRoleMappings(),
                },
            ],
        };
    }

    private static primaryGuild(runtime: IAppRuntime): IGuildConfigEntry {
        const enabled = runtime.guilds.filter((guild) => guild.enabled);
        return (
            enabled.find((guild) => guild.profile === 'black-dagger') ??
            enabled[0] ??
            runtime.guilds[0] ?? {
                id: '',
                profile: 'managed',
                enabled: false,
                botSettings: defaultBotSettings(60, false),
                roleMappings: emptyRoleMappings(),
            }
        );
    }

    private static buildFullConfig(): IConfig {
        const runtime = this.runtime ?? this.loadRuntime();
        const guild = this.primaryGuild(runtime);
        return configFromGuild(runtime.token, runtime.clientId, guild);
    }

    private static loadRuntime(): IAppRuntime {
        const managed = this.detectManagedRuntime();
        this.runtime = managed ? this.buildManagedRuntime(managed) : this.buildStandaloneRuntime();
        return this.runtime;
    }

    public static loadConfig(): IConfig {
        this.loadRuntime();
        this.cached = this.buildFullConfig();
        return this.cached;
    }

    /** Live config after {@link loadConfig} or {@link reloadFromDisk} / {@link saveBotSettings}. */
    public static getConfig(): IConfig {
        if (!this.cached) {
            return this.loadConfig();
        }
        return this.cached;
    }

    public static getRuntime(): IAppRuntime {
        if (!this.runtime) {
            this.loadConfig();
        }
        return this.runtime!;
    }

    public static isManaged(): boolean {
        return this.getRuntime().managed;
    }

    public static getEnabledGuilds(): IGuildConfigEntry[] {
        return this.getRuntime().guilds.filter((guild) => guild.enabled);
    }

    public static getEnabledBlackDaggerGuilds(): IGuildConfigEntry[] {
        return this.getEnabledGuilds().filter((guild) => guild.profile === 'black-dagger');
    }

    public static getGuildEntry(guildId: string | null | undefined): IGuildConfigEntry | null {
        if (!guildId) return null;
        return this.getRuntime().guilds.find((guild) => guild.id === guildId) ?? null;
    }

    public static isGuildEnabled(guildId: string | null | undefined): boolean {
        const guild = this.getGuildEntry(guildId);
        return Boolean(guild?.enabled);
    }

    public static profileForGuild(guildId: string | null | undefined): GuildProfile | null {
        return this.getGuildEntry(guildId)?.profile ?? null;
    }

    public static isBlackDaggerGuild(guildId: string | null | undefined): boolean {
        const guild = this.getGuildEntry(guildId);
        return Boolean(guild?.enabled && guild.profile === 'black-dagger');
    }

    public static configForGuild(guildId: string | null | undefined): IConfig | null {
        const guild = this.getGuildEntry(guildId);
        if (!guild?.enabled) return null;
        const runtime = this.getRuntime();
        return configFromGuild(runtime.token, runtime.clientId, guild);
    }

    public static needsDatabase(): boolean {
        return this.getEnabledBlackDaggerGuilds().length > 0;
    }

    /** Re-read runtime/guild JSON from disk. Returns whether Discord token or client id changed. */
    public static reloadFromDisk(): { config: IConfig; credentialsChanged: boolean } {
        const previous = this.runtime;
        this.loadRuntime();
        this.cached = this.buildFullConfig();
        const credentialsChanged = Boolean(
            previous &&
            (previous.token !== this.runtime!.token || previous.clientId !== this.runtime!.clientId),
        );
        return { config: this.cached, credentialsChanged };
    }

    public static saveBotSettings(settings: IBotSettings): IConfig {
        if (this.isManaged()) {
            throw new Error('Managed mode uses the Archeron panel for settings. Local writes are disabled.');
        }
        const validated = parseBotSettingsJson(JSON.parse(JSON.stringify(settings)) as unknown);
        const filePath = this.getBotSettingsPath();
        writeFileSync(filePath, JSON.stringify(validated, null, 2), 'utf-8');
        this.loadRuntime();
        this.cached = this.buildFullConfig();
        return this.cached;
    }

    /** Current persisted settings (for admin API). */
    public static readBotSettingsForAdmin(): IBotSettings {
        if (this.isManaged()) {
            return this.primaryGuild(this.getRuntime()).botSettings;
        }
        return this.readOrCreateBotSettings();
    }

    /** Write `data/roleMappings.json`, reload config cache, and return full config. */
    public static saveRoleMappings(raw: unknown): IConfig {
        if (this.isManaged()) {
            throw new Error('Managed mode uses the Archeron panel for role mappings. Local writes are disabled.');
        }
        const validated = parseRoleMappingsJson(JSON.parse(JSON.stringify(raw)) as unknown);
        const filePath = this.getRoleMappingsPath();
        const dir = dirname(filePath);
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        writeFileSync(filePath, JSON.stringify(validated, null, 2), 'utf-8');
        this.loadRuntime();
        this.cached = this.buildFullConfig();
        return this.cached;
    }
}
