import { prepareRuntime } from './base/lib/prepareRuntime.js';
import { ConfigLoader } from './base/classes/ConfigLoader.js';

prepareRuntime();
const config = ConfigLoader.getConfig();

console.log('Token loaded:', config.token ? 'Successfully loaded' : 'Failed to load');

export { config };
