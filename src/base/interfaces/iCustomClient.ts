import type { IConfig } from './iConfig.js';

export default interface ICustomClient {
    config: IConfig

    Init(): void

    reloadRuntimeConfig(): void
}