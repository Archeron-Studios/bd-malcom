/**
 * Builds malcom-win-x64.zip for the Archeron agent HTTP archive installer.
 * Run after `npm run build`. Does not include .env or live data/*.json.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
    cpSync,
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "release");
const stageDir = join(outDir, "stage");
const zipName = "malcom-win-x64.zip";
const zipPath = join(outDir, zipName);

function run(command, args, cwd) {
    const result = spawnSync(command, args, {
        cwd,
        stdio: "inherit",
        shell: true,
        env: process.env,
    });
    if (result.status !== 0) {
        throw new Error(`${command} ${args.join(" ")} failed with exit ${result.status ?? "unknown"}`);
    }
}

function copyRequired(from, to) {
    if (!existsSync(from)) {
        throw new Error(`Missing required path: ${from}`);
    }
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
}

function sha256File(path) {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function zipStage() {
    if (existsSync(zipPath)) rmSync(zipPath);
    if (process.platform === "win32") {
        run("powershell", [
            "-NoProfile",
            "-Command",
            `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${zipPath}' -Force`,
        ], root);
        return;
    }
    run("zip", ["-r", zipPath, "."], stageDir);
}

if (!existsSync(join(root, "dist", "index.js"))) {
    throw new Error("dist/index.js is missing. Run npm run build first.");
}
if (!existsSync(join(root, "public", "admin.html"))) {
    throw new Error("public/admin.html is missing.");
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

copyRequired(join(root, "dist"), join(stageDir, "dist"));
copyRequired(join(root, "package.json"), join(stageDir, "package.json"));
copyRequired(join(root, "package-lock.json"), join(stageDir, "package-lock.json"));
copyRequired(join(root, "public", "admin.html"), join(stageDir, "public", "admin.html"));
copyRequired(join(root, "prisma"), join(stageDir, "prisma"));

run("npm", ["ci", "--omit=dev"], stageDir);

const generatedClient = join(root, "node_modules", ".prisma");
if (!existsSync(generatedClient)) {
    throw new Error("Generated Prisma client is missing. Run npm run prisma:generate first.");
}
copyRequired(generatedClient, join(stageDir, "node_modules", ".prisma"));

zipStage();

const sha256 = sha256File(zipPath);
writeFileSync(join(outDir, `${zipName}.sha256`), `${sha256}  ${zipName}\n`, "utf8");

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = process.env.GITHUB_REF_NAME?.replace(/^v/, "") || pkg.version || "0.0.0";
const repo = process.env.GITHUB_REPOSITORY || "Archeron-Studios/bd-malcom";
const manifest = {
    version,
    url: `https://github.com/${repo}/releases/latest/download/${zipName}`,
    sha256,
    publishedAt: new Date().toISOString(),
};
writeFileSync(join(outDir, "malcom-release.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

console.log(`[pack] Wrote ${zipPath}`);
console.log(`[pack] sha256 ${sha256}`);
console.log(`[pack] Wrote ${join(outDir, "malcom-release.json")}`);
