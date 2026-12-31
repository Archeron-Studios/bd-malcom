import { existsSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

let cachedPackageRoot: string | null = null;
let cachedDataDir: string | null = null;

function walkToPackageRoot(startDir: string): string | null {
    let dir = startDir;
    for (let i = 0; i < 10; i++) {
        if (existsSync(join(dir, "package.json"))) {
            return dir;
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

/** Instance game folder: dist/, public/, prisma/, package.json. */
export function getPackageRoot(): string {
    if (cachedPackageRoot) return cachedPackageRoot;
    const fromEnv = process.env.MALCOM_PACKAGE_ROOT?.trim();
    if (fromEnv) {
        cachedPackageRoot = resolve(fromEnv);
        return cachedPackageRoot;
    }
    const walked = walkToPackageRoot(dirname(fileURLToPath(import.meta.url)));
    cachedPackageRoot = walked ?? process.cwd();
    return cachedPackageRoot;
}

/** Instance root: data/, logs/, runtime.json. */
export function getDataDir(): string {
    if (cachedDataDir) return cachedDataDir;
    const fromEnv = process.env.MALCOM_DATA_DIR?.trim();
    cachedDataDir = fromEnv ? resolve(fromEnv) : process.cwd();
    return cachedDataDir;
}

export function packagePath(...parts: string[]): string {
    return resolve(getPackageRoot(), ...parts);
}

export function dataPath(...parts: string[]): string {
    return resolve(getDataDir(), "data", ...parts);
}

export function logsPath(...parts: string[]): string {
    return resolve(getDataDir(), "logs", ...parts);
}

export function runtimeJsonPath(): string {
    const primary = dataPath("runtime.json");
    if (existsSync(primary)) return primary;
    const cwdFallback = resolve(process.cwd(), "data", "runtime.json");
    if (cwdFallback !== primary && existsSync(cwdFallback)) return cwdFallback;
    return primary;
}

export function guildsJsonPath(): string {
    const primary = dataPath("guilds.json");
    if (existsSync(primary)) return primary;
    const cwdFallback = resolve(process.cwd(), "data", "guilds.json");
    if (cwdFallback !== primary && existsSync(cwdFallback)) return cwdFallback;
    return primary;
}
