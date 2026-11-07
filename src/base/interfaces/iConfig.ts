export interface IRoleMappings {
    /**
     * Discord role IDs applied to every synced member (anyone with a service record).
     * Not keyed by assignment, rank, MOS, or staff shop — use for baseline roles only.
     */
    defaultRoles?: string[];
    /**
     * Maps assignment values (e.g. "Alpha 1") to one or more Discord role IDs
     */
    assignments: Record<string, string | string[]>;
    /**
     * Maps rank values (e.g. "Corporal") to one or more Discord role IDs
     */
    ranks: Record<string, string | string[]>;
    /**
     * Maps MOS values (e.g. "Rifleman") to one or more Discord role IDs
     */
    mos: Record<string, string | string[]>;
    /**
     * Maps trainedMOS values (e.g. "Medic") to one or more Discord role IDs
     */
    trainedMOS: Record<string, string | string[]>;
    /**
     * Maps staff shop values (e.g. "S1", "S2") to one or more Discord role IDs
     */
    sshops: Record<string, string | string[]>;
    /**
     * Member timezone (`EU` / `NA`) → company Discord role.
     * NA is Alpha Company; EU is Bravo Company. Role sync swaps these on timezone change.
     */
    timezones?: Record<string, string | string[]>;
    /**
     * Website `User.role` values → Discord role IDs.
     * `MEMBER` (BD Member on the site) grants the Black Dagger role.
     */
    websiteRoles?: Record<string, string | string[]>;
}

/** Nickname formatting during member sync (see `data/botSettings.json`). */
export interface INicknameSyncSettings {
    /**
     * Placeholders: `{rankAbbr}`, `{playerName}`.
     * Default matches site style, e.g. `LCDR. R. Ribbington`.
     */
    nicknameTemplate: string;
    /** Full rank label (as in DB) → abbreviation; merged over built-in MARINE/NAVY table. */
    nicknameRankAbbrevOverrides: Record<string, string>;
}

export const DEFAULT_NICKNAME_SYNC_SETTINGS: INicknameSyncSettings = {
    nicknameTemplate: "{rankAbbr}. {playerName}",
    nicknameRankAbbrevOverrides: {},
};

export const DEFAULT_OP_IMAGE_URL =
    "https://files.edgestore.dev/ud9fzpj1ob8g1pdp/BDImages/_public/christmas.png";

/** Role pings when a new signup announcement is posted, by post kind. */
export interface ISignupAnnouncementPingRoleIds {
    main: string[];
    fun: string[];
    gamenight: string[];
}

export const DEFAULT_SIGNUP_ANNOUNCEMENT_PING_ROLE_IDS: ISignupAnnouncementPingRoleIds = {
    main: [],
    fun: [],
    gamenight: [],
};

/** Default minimum hours before `startUtc` when a scheduled main op signup post goes out. */
export const DEFAULT_SCHEDULED_MAIN_OP_POST_LEAD_HOURS = 19;

export type HoneypotAction = "kick" | "ban";

/** Anti-spam honeypot trap channel settings (inspired by https://github.com/RiskyMH/honeypot). */
export interface IHoneypotSettings {
    /** Discord channel IDs that act as honeypot traps. */
    channelIds: string[];
    /**
     * `kick` = softban (ban then unban) so Discord deletes recent messages.
     * `ban` = permanent ban.
     */
    action: HoneypotAction;
    /** Log channel override; empty uses `channels.logs`. */
    logChannelId: string;
    /** Role IDs that may post in honeypot channels without being moderated. */
    exemptRoleIds: string[];
    /** Seconds of message history to purge when banning (Discord max 604800). */
    deleteMessageSeconds: number;
    dmUser: boolean;
    postWarningMessage: boolean;
    warningMessage: string;
}

export const DEFAULT_HONEYPOT_SETTINGS: IHoneypotSettings = {
    channelIds: [],
    action: "kick",
    logChannelId: "",
    exemptRoleIds: [],
    deleteMessageSeconds: 3600,
    dmUser: true,
    postWarningMessage: true,
    warningMessage:
        "🍯 **Honeypot channel** — do not post here. Anyone who messages in this channel will be removed from the server.",
};

/** Persisted in `data/botSettings.json` — safe to edit via admin UI (no Discord token). */
export interface IBotSettings {
    /**
     * How often the bot runs automatic role sync (matches service records to Discord roles).
     * Clamped on load/save (typically 5–10080 minutes).
     */
    roleAutoSyncIntervalMinutes: number;
    helloChannelId: string;
    channels: {
        s1: string;
        s2: string;
        s3: string;
        s4: string;
        s5: string;
        mainop: string;
        announcements: string;
        /** Optional. Empty posts EU ops in `announcements`. */
        announcementsEu: string;
        /** Optional. Empty posts NA ops in `announcements`. */
        announcementsNa: string;
        loa: string;
        logs: string;
        /** Ticket Center channel for the training-request panel. Empty uses the built-in channel id. */
        ticketCenter: string;
    };
    permissions: {
        mainOpAdminRoleIds: string[];
        zeusRequiredRoleIds: string[];
        /** Extra roles (on top of Zeus) allowed to use /uploadpbo, /sendpbo and its server list. */
        pboUploadRoleIds: string[];
        /** Black Dagger Company member role — required to submit per-op LOA. */
        bdcMemberRoleId: string;
    };
    features: {
        operationCommandsEnabled: boolean;
        roleSyncEnabled: boolean;
        autoRoleSyncEnabled: boolean;
        scheduledMainOpPostsEnabled: boolean;
        honeypotEnabled: boolean;
    };
    honeypot: IHoneypotSettings;
    nicknameSync: INicknameSyncSettings;
    operations: {
        defaultOpImageUrl: string;
        /** Role IDs pinged when a new signup announcement is posted, by post kind. */
        signupAnnouncementPingRoleIds: ISignupAnnouncementPingRoleIds;
        /**
         * Minimum hours before `startUtc` for a scheduled main/campaign signup post.
         * NA posts at 00:00 US Eastern. EU posts at 00:00 UK time. Same-day midnight when that meets this lead, otherwise the prior day on that clock.
         */
        scheduledMainOpPostLeadHours: number;
    };
}

export interface IConfig {
    token: string;
    clientId: string;
    helloChannelId: string;
    guildId: string;
    roleAutoSyncIntervalMinutes: number;
    roleMappings: IRoleMappings;
    // Channel IDs for different message types
    channels: {
        s1: string;
        s2: string;
        s3: string;
        s4: string;
        s5: string;
        mainop: string;
        announcements: string;
        announcementsEu: string;
        announcementsNa: string;
        loa: string;
        logs: string;
        /** Ticket Center channel for the training-request panel. Empty uses the built-in channel id. */
        ticketCenter: string;
    };
    permissions: {
        mainOpAdminRoleIds: string[];
        zeusRequiredRoleIds: string[];
        /** Extra roles (on top of Zeus) allowed to use /uploadpbo, /sendpbo and its server list. */
        pboUploadRoleIds: string[];
        /** Black Dagger Company member role — required to submit per-op LOA. */
        bdcMemberRoleId: string;
    };
    features: {
        operationCommandsEnabled: boolean;
        roleSyncEnabled: boolean;
        autoRoleSyncEnabled: boolean;
        scheduledMainOpPostsEnabled: boolean;
        honeypotEnabled: boolean;
    };
    honeypot: IHoneypotSettings;
    nicknameSync: INicknameSyncSettings;
    operations: {
        defaultOpImageUrl: string;
        signupAnnouncementPingRoleIds: ISignupAnnouncementPingRoleIds;
        scheduledMainOpPostLeadHours: number;
    };
}