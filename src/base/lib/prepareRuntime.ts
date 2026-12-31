import { config } from "dotenv";
import { existsSync, readFileSync } from "fs";
import { ConfigLoader } from "../classes/ConfigLoader.js";
import { getDataDir, getPackageRoot, runtimeJsonPath } from "./paths.js";

function runtimeLooksManaged(): boolean {
    const path = runtimeJsonPath();
    if (!existsSync(path)) return false;
    try {
        const raw = JSON.parse(readFileSync(path, "utf-8")) as { managedBy?: unknown };
        return raw.managedBy === "archeron";
    } catch {
        return false;
    }
}

/** Resolve package/data roots, load secrets, and cache config before Prisma or Discord start. */
export function prepareRuntime(): void {
    getPackageRoot();
    getDataDir();
    if (!runtimeLooksManaged()) {
        config();
    }
    ConfigLoader.loadConfig();
}
