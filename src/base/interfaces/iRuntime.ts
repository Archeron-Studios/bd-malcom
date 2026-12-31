import type { IBotSettings, IRoleMappings } from "./iConfig.js";

export type GuildProfile = "black-dagger" | "managed";

export interface IRuntimeFile {
    managedBy: string;
    instanceId: string;
    discordToken: string;
    discordClientId: string;
    databaseUrl?: string;
    directUrl?: string;
    archeronPanelUrl?: string;
    archeronApiKey?: string;
    controlHost?: string;
    controlPort?: number;
    controlToken: string;
    adminEnabled?: boolean;
}

export interface IGuildConfigEntry {
    id: string;
    profile: GuildProfile;
    enabled: boolean;
    botSettings: IBotSettings;
    roleMappings: IRoleMappings;
}

export interface IGuildsFile {
    leaveWhenRemoved: boolean;
    guilds: IGuildConfigEntry[];
}

export interface IAppRuntime {
    managed: boolean;
    instanceId: string | null;
    token: string;
    clientId: string;
    databaseUrl: string | null;
    directUrl: string | null;
    archeronPanelUrl: string | null;
    archeronApiKey: string | null;
    controlHost: string;
    controlPort: number;
    controlToken: string | null;
    adminEnabled: boolean;
    leaveWhenRemoved: boolean;
    guilds: IGuildConfigEntry[];
}

export interface IControlStatus {
    ready: boolean;
    inviteUrl: string;
    joinedGuilds: Array<{ id: string; name: string }>;
    configuredGuildIds: string[];
    missingGuildIds: string[];
}
