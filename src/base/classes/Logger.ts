import * as fs from 'fs';
import * as path from 'path';
import { logsPath } from '../lib/paths.js';

export class Logger {
    private static logFilePath: string | undefined;

    /** Resolved absolute path to the logs directory (under MALCOM_DATA_DIR or cwd). */
    public static getLogsDirectory(): string {
        return logsPath();
    }

    /** List `*.txt` log files in the logs directory, newest first. */
    public static listLogFiles(): Array<{ name: string; size: number; mtimeMs: number }> {
        const dir = this.getLogsDirectory();
        if (!fs.existsSync(dir)) {
            return [];
        }
        const names = fs.readdirSync(dir);
        const out: Array<{ name: string; size: number; mtimeMs: number }> = [];
        for (const name of names) {
            if (!name.endsWith('.txt')) continue;
            const full = path.join(dir, name);
            let st: fs.Stats;
            try {
                st = fs.statSync(full);
            } catch {
                continue;
            }
            if (!st.isFile()) continue;
            out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
        }
        out.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return out;
    }

    /**
     * Read the tail of a log file. `fileName` must be a basename only (e.g. `bot-2025-....txt`).
     */
    public static readLogTail(
        fileName: string,
        maxLines: number
    ): { content: string; linesReturned: number; fileSize: number; truncated: boolean } {
        const base = path.basename(fileName);
        if (base !== fileName || base.includes('..') || base.length === 0) {
            throw new Error('Invalid log file name');
        }
        const dir = this.getLogsDirectory();
        const full = path.resolve(dir, base);
        const rel = path.relative(dir, full);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error('Invalid log path');
        }
        if (!fs.existsSync(full)) {
            throw new Error('Log file not found');
        }
        const st = fs.statSync(full);
        if (!st.isFile()) {
            throw new Error('Not a file');
        }
        const cap = Math.min(Math.max(maxLines, 1), 10_000);
        const buf = fs.readFileSync(full);
        const text = buf.toString('utf-8');
        const allLines = text.split(/\n/);
        const slice = allLines.length > cap ? allLines.slice(-cap) : allLines;
        const truncated = allLines.length > slice.length;
        return {
            content: slice.join('\n'),
            linesReturned: slice.length,
            fileSize: st.size,
            truncated,
        };
    }

    /** Full file read for download; max 15MB. Same basename rules as {@link readLogTail}. */
    public static readLogFileForDownload(fileName: string): Buffer {
        const base = path.basename(fileName);
        if (base !== fileName || base.includes('..') || base.length === 0) {
            throw new Error('Invalid log file name');
        }
        const dir = this.getLogsDirectory();
        const full = path.resolve(dir, base);
        const rel = path.relative(dir, full);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error('Invalid log path');
        }
        if (!fs.existsSync(full)) {
            throw new Error('Log file not found');
        }
        const st = fs.statSync(full);
        if (!st.isFile()) {
            throw new Error('Not a file');
        }
        const max = 15 * 1024 * 1024;
        if (st.size > max) {
            throw new Error(`File too large (max ${max} bytes). Use tail view instead.`);
        }
        return fs.readFileSync(full);
    }

    /**
     * Initialize the logger - creates log directory and file
     * Call this when the bot starts
     */
    public static initialize(): void {
        // Create logs directory if it doesn't exist
        const logDir = this.getLogsDirectory();
        if (!fs.existsSync(logDir)) {
            fs.mkdirSync(logDir, { recursive: true });
        }

        // Create timestamped log file
        const timestamp = new Date().toISOString().replace(/:/g, '-').replace(/\..+/, '');
        this.logFilePath = path.join(logDir, `bot-${timestamp}.txt`);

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
    public static getLogFilePath(): string | undefined {
        return this.logFilePath;
    }
}
