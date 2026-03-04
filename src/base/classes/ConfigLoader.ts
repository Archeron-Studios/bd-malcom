import { config } from 'dotenv';
import type { IConfig, IRoleMappings } from '../interfaces/iConfig.js';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Load environment variables from .env file
config();

export class ConfigLoader {
    public static loadConfig(): IConfig {
        const token = process.env.BD_DISCORD_TOKEN;
        const clientId = process.env.BD_DISCORD_CLIENTID;
        const helloChannelId = "489781584350674945";
        const guildId = process.env.BD_GUILD_ID;
        const pboUploadDir = process.env.PBO_UPLOAD_DIR || './temp/pbo_uploads';

        if (!token) {
            throw new Error('BD_DISCORD_TOKEN environment variable is required');
        }

        if (!clientId) {
            throw new Error('BD_DISCORD_CLIENTID environment variable is required');
        }

        if (!guildId) {
            throw new Error('BD_GUILD_ID environment variable is required');
        }

        const roleMappings = this.loadRoleMappings();

        return {
            token,
            clientId,
            helloChannelId,
            guildId,
            roleMappings,
            pboUploadDir,
        };
    }

    private static loadRoleMappings(): IRoleMappings {
        try {
            const __dirname = dirname(fileURLToPath(import.meta.url));
            const filePath = resolve(__dirname, '../../../data/roleMappings.json');
            const raw = readFileSync(filePath, 'utf-8');
            return JSON.parse(raw) as IRoleMappings;
        } catch {
            console.warn('No roleMappings.json found, using empty mappings.');
            return { assignments: {}, ranks: {}, mos: {}, trainedMOS: {} };
        }
    }
}
