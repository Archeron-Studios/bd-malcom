import { config } from 'dotenv';
import type { IConfig, IRoleMappings, IBotSettings, INicknameSyncSettings, IHoneypotSettings } from '../interfaces/iConfig.js';
import {
    DEFAULT_NICKNAME_SYNC_SETTINGS,
    DEFAULT_OP_IMAGE_URL,
    DEFAULT_HONEYPOT_SETTINGS,
    DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS,
    DEFAULT_SIGNUP_ANNOUNCEMENT_PING_ROLE_IDS,
} from '../interfaces/iConfig.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
config();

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
    return {
        roleAutoSyncIntervalMinutes: clampRoleAutoSyncIntervalMinutes(
            Number.isFinite(envMin) ? envMin : 60,
        ),
        helloChannelId: process.env.HELLO_CHANNEL_ID ?? '489781584350674945',
        channels: {
            s1: process.env.CHANNEL_S1 ?? '',
            s2: process.env.CHANNEL_S2 ?? '',
            s3: process.env.CHANNEL_S3 ?? '',
            s4: process.env.CHANNEL_S4 ?? '',
            s5: process.env.CHANNEL_S5 ?? '',
            mainop: process.env.CHANNEL_MAINOP ?? '',
            announcements: process.env.CHANNEL_ANNOUNCEMENTS ?? '',
            announcementsEu: process.env.CHANNEL_ANNOUNCEMENTS_EU ?? '',
            announcementsNa: process.env.CHANNEL_ANNOUNCEMENTS_NA ?? '',
            loa: process.env.CHANNEL_LOA ?? '',
            logs: process.env.CHANNEL_LOGS ?? '',
            ticketCenter: process.env.CHANNEL_TICKET_CENTER ?? '',
        },
        permissions: {
            mainOpAdminRoleIds: parseCommaList(process.env.MAINOP_ADMIN_ROLE_IDS),
            zeusRequiredRoleIds: parseCommaList(process.env.ZEUS_REQUIRED_ROLE_IDS),
            pboUploadRoleIds: [],
            bdcMemberRoleId: process.env.BDC_MEMBER_ROLE_ID ?? '',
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
            defaultOpImageUrl: process.env.DEFAULT_OP_IMAGE_URL?.trim() || DEFAULT_OP_IMAGE_URL,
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

function parseBotSettingsJson(raw: unknown): IBotSettings {
    if (!isRecord(raw)) {
        throw new Error('botSettings.json must be a JSON object');
    }
    const ch = raw.channels;
    if (!isRecord(ch)) {
        throw new Error('botSettings.json: missing or invalid "channels"');
    }
    const perm = raw.permissions;
    if (!isRecord(perm)) {
        throw new Error('botSettings.json: missing or invalid "permissions"');
    }
    const mainOp = perm.mainOpAdminRoleIds;
    const zeus = perm.zeusRequiredRoleIds;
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

export class ConfigLoader {
    private static cached: IConfig | null = null;

    private static getBotSettingsPath(): string {
        return resolve(process.cwd(), 'data', 'botSettings.json');
    }

    private static getRoleMappingsPath(): string {
        return resolve(process.cwd(), 'data', 'roleMappings.json');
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

    private static buildFullConfig(): IConfig {
        const { token, clientId, guildId } = this.readSecretsFromEnv();
        const bot = this.readOrCreateBotSettings();
        return {
            token,
            clientId,
            guildId,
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
            roleMappings: this.loadRoleMappings(),
        };
    }

    public static loadConfig(): IConfig {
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

    /** Re-read `data/botSettings.json` and role mappings from disk (e.g. after manual file edit). */
    public static reloadFromDisk(): IConfig {
        this.cached = this.buildFullConfig();
        return this.cached;
    }

    public static saveBotSettings(settings: IBotSettings): IConfig {
        const validated = parseBotSettingsJson(JSON.parse(JSON.stringify(settings)) as unknown);
        const filePath = this.getBotSettingsPath();
        writeFileSync(filePath, JSON.stringify(validated, null, 2), 'utf-8');
        this.cached = this.buildFullConfig();
        return this.cached;
    }

    /** Current persisted settings (for admin API). */
    public static readBotSettingsForAdmin(): IBotSettings {
        return this.readOrCreateBotSettings();
    }

    /** Write `data/roleMappings.json`, reload config cache, and return full config. */
    public static saveRoleMappings(raw: unknown): IConfig {
        const validated = parseRoleMappingsJson(JSON.parse(JSON.stringify(raw)) as unknown);
        const filePath = this.getRoleMappingsPath();
        const dir = dirname(filePath);
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        writeFileSync(filePath, JSON.stringify(validated, null, 2), 'utf-8');
        this.cached = this.buildFullConfig();
        return this.cached;
    }
}
