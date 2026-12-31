import { config } from 'dotenv';
import { readFileSync } from 'fs';
import type { IConfig } from '../interfaces/iConfig.js';
import { dataPath } from '../lib/paths.js';

// Load environment variables from .env file
config();

export class ConfigManager {
    public static loadConfig(): IConfig {
        // Read the config file
        const configPath = dataPath('config.json');
        const configFile = readFileSync(configPath, 'utf-8');
        
        // Replace environment variable placeholders
        const processedConfig = configFile.replace(/\$\{([^}]+)\}/g, (match, envVar) => {
            const value = process.env[envVar];
            if (!value) {
                throw new Error(`Environment variable ${envVar} is not defined`);
            }
            return value;
        });
        
        // Parse the processed JSON
        const config: IConfig = JSON.parse(processedConfig);
        
        return config;
    }
}
