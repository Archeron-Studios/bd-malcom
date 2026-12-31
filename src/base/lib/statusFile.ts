import { mkdirSync, writeFileSync } from "fs";
import { dirname } from "path";
import type { Client } from "discord.js";
import { ConfigLoader } from "../classes/ConfigLoader.js";
import type { IControlStatus } from "../interfaces/iRuntime.js";
import { buildInviteUrl } from "./inviteUrl.js";
import { dataPath } from "./paths.js";

export function buildControlStatus(client: Client, ready: boolean): IControlStatus {
    const runtime = ConfigLoader.getRuntime();
    const configuredGuildIds = ConfigLoader.getEnabledGuilds().map((guild) => guild.id);
    const joinedGuilds = [...client.guilds.cache.values()].map((guild) => ({
        id: guild.id,
        name: guild.name,
    }));
    const joinedIds = new Set(joinedGuilds.map((guild) => guild.id));
    return {
        ready,
        inviteUrl: buildInviteUrl(runtime.clientId),
        joinedGuilds,
        configuredGuildIds,
        missingGuildIds: configuredGuildIds.filter((id) => !joinedIds.has(id)),
    };
}

export function writeStatusFile(client: Client, ready: boolean): IControlStatus {
    const status = buildControlStatus(client, ready);
    const path = dataPath("status.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(status, null, 2), "utf-8");
    return status;
}
