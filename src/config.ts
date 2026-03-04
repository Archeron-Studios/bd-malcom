import { ConfigLoader } from './base/classes/ConfigLoader.js';
// Or alternatively: import { ConfigManager } from './base/classes/ConfigManager.js';

// Load configuration
const config = ConfigLoader.loadConfig();

// Use the token
console.log('Token loaded:', config.token ? 'Successfully loaded' : 'Failed to load');

export { config };
