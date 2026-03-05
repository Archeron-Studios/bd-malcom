import * as fs from 'fs';
import * as path from 'path';

export class Logger {
    private static logFilePath: string;
    private static logDir: string = './logs';

    /**
     * Initialize the logger - creates log directory and file
     * Call this when the bot starts
     */
    public static initialize(): void {
        // Create logs directory if it doesn't exist
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }

        // Create timestamped log file
        const timestamp = new Date().toISOString().replace(/:/g, '-').replace(/\..+/, '');
        this.logFilePath = path.join(this.logDir, `bot-${timestamp}.txt`);

        // Write initial log entry
        this.writeToFile('='.repeat(80));
        this.writeToFile(`Bot Started: ${new Date().toISOString()}`);
        this.writeToFile('='.repeat(80));
        this.writeToFile('');

        console.log(`[Logger] Log file created: ${this.logFilePath}`);
    }

    /**
     * Log a command execution
     * @param commandName - Name of the command that was run
     * @param userId - Discord user ID who ran the command
     * @param username - Discord username who ran the command
     * @param guildId - Guild ID where command was run (optional)
     * @param additionalInfo - Any additional information (optional)
     */
    public static logCommand(
        commandName: string,
        userId: string,
        username: string,
        guildId?: string,
        additionalInfo?: string
    ): void {
        const timestamp = new Date().toISOString();
        const guildInfo = guildId ? ` | Guild: ${guildId}` : '';
        const extraInfo = additionalInfo ? ` | ${additionalInfo}` : '';
        
        const logEntry = `[${timestamp}] COMMAND: /${commandName} | User: ${username} (${userId})${guildInfo}${extraInfo}`;
        
        this.writeToFile(logEntry);
        console.log(`[Logger] ${logEntry}`);
    }

    /**
     * Log a general event
     * @param event - Event name or type
     * @param message - Message to log
     * @param data - Optional data object
     */
    public static logEvent(event: string, message: string, data?: any): void {
        const timestamp = new Date().toISOString();
        const dataStr = data ? ` | Data: ${JSON.stringify(data)}` : '';
        
        const logEntry = `[${timestamp}] EVENT: ${event} | ${message}${dataStr}`;
        
        this.writeToFile(logEntry);
        console.log(`[Logger] ${logEntry}`);
    }

    /**
     * Log an error
     * @param context - Where the error occurred
     * @param error - Error object or message
     */
    public static logError(context: string, error: any): void {
        const timestamp = new Date().toISOString();
        const errorMsg = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : '';
        
        const logEntry = `[${timestamp}] ERROR: ${context} | ${errorMsg}`;
        
        this.writeToFile(logEntry);
        if (stack) {
            this.writeToFile(`  Stack: ${stack}`);
        }
        console.error(`[Logger] ${logEntry}`);
    }

    /**
     * Write a raw message to the log file
     * @param message - Message to write
     */
    private static writeToFile(message: string): void {
        if (!this.logFilePath) {
            console.warn('[Logger] Logger not initialized! Call Logger.initialize() first.');
            return;
        }

        try {
            fs.appendFileSync(this.logFilePath, message + '\n', 'utf-8');
        } catch (err) {
            console.error('[Logger] Failed to write to log file:', err);
        }
    }

    /**
     * Get the current log file path
     */
    public static getLogFilePath(): string {
        return this.logFilePath;
    }
}
