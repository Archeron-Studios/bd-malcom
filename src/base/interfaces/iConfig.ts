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
}

/** Persisted in `data/botSettings.json` — safe to edit via admin UI (no Discord token). */
export interface IBotSettings {
    /**
     * How often the bot runs automatic role sync (matches service records to Discord roles).
     * Clamped on load/save (typically 5–10080 minutes).
     */
    roleAutoSyncIntervalMinutes: number;
    helloChannelId: string;
    pboUploadDir: string;
    channels: {
        s1: string;
        s2: string;
        s3: string;
        s4: string;
        s5: string;
        mainop: string;
        logs: string;
    };
    permissions: {
        mainOpAdminRoleIds: string[];
        zeusRequiredRoleIds: string[];
    };
    features: {
        operationCommandsEnabled: boolean;
        roleSyncEnabled: boolean;
        autoRoleSyncEnabled: boolean;
        scheduledMainOpPostsEnabled: boolean;
    };
}

export interface IConfig {
    token: string;
    clientId: string;
    helloChannelId: string;
    guildId: string;
    roleAutoSyncIntervalMinutes: number;
    roleMappings: IRoleMappings;
    pboUploadDir: string;
    // Channel IDs for different message types
    channels: {
        s1: string;
        s2: string;
        s3: string;
        s4: string;
        s5: string;
        mainop: string;
        logs: string;
    };
    permissions: {
        mainOpAdminRoleIds: string[];
        zeusRequiredRoleIds: string[];
    };
    features: {
        operationCommandsEnabled: boolean;
        roleSyncEnabled: boolean;
        autoRoleSyncEnabled: boolean;
        scheduledMainOpPostsEnabled: boolean;
    };
}