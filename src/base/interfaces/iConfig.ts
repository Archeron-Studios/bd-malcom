export interface IRoleMappings {
    /** Maps Assignment values (e.g. "Alpha 1") to Discord role IDs */
    assignments: Record<string, string>;
    /** Maps Rank values (e.g. "Corporal") to Discord role IDs */
    ranks: Record<string, string>;
    /** Maps MOS values (e.g. "Rifleman") to Discord role IDs */
    mos: Record<string, string>;
    /** Maps trainedMOS values (e.g. "Medic") to Discord role IDs */
    trainedMOS: Record<string, string>;
}

export interface IConfig {
    token: string;
    clientId: string;
    helloChannelId: string;
    guildId: string;
    roleMappings: IRoleMappings;
    pboUploadDir: string;
    // Channel IDs for different message types
    channels: {
        s1: string;
        s2: string;
        s3: string;
        s4: string;
        s5: string;
        logs: string;
    };
}