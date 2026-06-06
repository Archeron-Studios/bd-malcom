/**
 * Ensures DIRECT_URL is set before Prisma CLI runs (required for migrate on Neon).
 * Neon pooler hostnames contain `-pooler`; migrations need the direct host.
 */
import { config } from "dotenv";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { dirname, resolve } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, "..", ".env") });

if (!process.env.DIRECT_URL?.trim()) {
    const pooled = process.env.DATABASE_URL?.trim();
    if (pooled?.includes("-pooler.")) {
        process.env.DIRECT_URL = pooled.replace("-pooler.", ".");
        console.warn(
            "[Prisma] DIRECT_URL was derived from DATABASE_URL (removed -pooler). " +
                "Add DIRECT_URL to .env using Neon’s direct connection string.",
        );
    } else if (pooled) {
        process.env.DIRECT_URL = pooled;
    }
}

if (!process.env.DIRECT_URL?.trim()) {
    console.error(
        "DIRECT_URL is not set. For Neon, copy the direct (non-pooler) connection string from the Neon console into .env as DIRECT_URL.",
    );
    process.exit(1);
}

const prismaArgs = process.argv.slice(2);
if (prismaArgs.length === 0) {
    console.error("Usage: node scripts/prisma-with-direct-url.mjs <prisma-args...>");
    process.exit(1);
}

const result = spawnSync("npx", ["prisma", ...prismaArgs], {
    stdio: "inherit",
    env: process.env,
    shell: true,
});

process.exit(result.status ?? 1);
