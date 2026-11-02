# Malcom Bot Documentation

This document explains the privileged role configuration, what each protected command requires, and where to change those settings.

## Permission Role Lists

### `MAINOP_ADMIN_ROLE_IDS`
- Purpose: Defines which Discord role IDs can run main-op administration commands.
- Format: Comma-separated role IDs in `.env` (example: `123,456,789`).
- Used as defaults when `data/botSettings.json` is first created.

### `ZEUS_REQUIRED_ROLE_IDS`
- Purpose: Defines which Discord role IDs can run Zeus/PBO-related privileged commands.
- Format: Comma-separated role IDs in `.env`.
- Also used as defaults for initial `data/botSettings.json`.

## Mission Upload (Archeron panel)

`/sendpbo file:<pbo> server:<pick from list>` uploads a mission straight onto an Arma 3 server through the Archeron panel API.

### `ARCHERON_PANEL_URL`
- Purpose: Base URL of the Archeron panel (example: `https://panel.example.com`, no trailing slash).
- Format: `.env` only.

### `ARCHERON_API_KEY`
- Purpose: Panel API key (starts with `ask_`). The key decides which servers appear in the `/sendpbo` server list.
- Format: `.env` only. Never put it in `data/*.json`; the bot only logs whether it is set.

If either variable is missing, `/sendpbo` replies that mission upload isn't configured.

## Runtime Source of Truth

After first boot, permissions are read from:
- `data/botSettings.json` -> `permissions.mainOpAdminRoleIds`
- `data/botSettings.json` -> `permissions.zeusRequiredRoleIds`

The admin web UI (`Settings` tab) updates those values via `/api/settings`.

## Privileged Slash Commands

### Requires `mainOpAdminRoleIds`
- `/forcesync`
- `/mainop`

### Requires `zeusRequiredRoleIds` or `pboUploadRoleIds`
- `/uploadpbo`
- `/sendpbo` (including its server autocomplete list)

`permissions.pboUploadRoleIds` is set in the admin UI under "Extra PBO upload roles" and grants PBO upload only, not the other Zeus commands.

### Requires `zeusRequiredRoleIds`
- `/funop`
- `/gamenight`

### Operation alerts
- Signup posts go to `channels.announcements` (falls back to `channels.mainop` if empty).
- Scheduled main op posts fire at **00:00 US Eastern (EST/EDT)** on the op’s Eastern calendar day when that is still at least **`operations.scheduledMainOpPostLeadHours`** (default **19**) before `startUtc`; otherwise **00:00 Eastern the previous day** (e.g. Sat 7pm EST op → post Sat 00:00 EST). Configurable in admin **Operation alerts** or `botSettings.json`.
- Per-op LOA uses `channels.loa` and requires `permissions.bdcMemberRoleId`.
- LOA records are stored in `bd_op_loa` (not `bd_f_eloa`, which is for extended LOA).

### No role gate in current code
- `/getroleid`
- `/checknextmainpost`

## Important Behavior

- If a required role list is empty, permission check returns `false` and nobody can run those gated commands.
- Passing check is "any match": a user only needs one role from the required list.

## Auto Role Sync Timing

- Config key: `roleAutoSyncIntervalMinutes`
- Stored in: `data/botSettings.json`
- UI location: Role mappings tab ("Automatic role sync")
- Allowed range: 5 to 10080 minutes

When saved through the admin UI, the bot reloads runtime config and reschedules role sync timers without needing a restart.

## Training requests

Ticket Center posts a training form. Submissions are stored in `bd_f_training`, which bd-web creates and migrates. This bot does not add columns or migrations for that table. It reads the saved row, then pings the matching trainer role in S3-training.

- `channels.ticketCenter` in `data/botSettings.json` selects the Ticket Center channel. Leave it empty to use the built-in channel.
- `TRAINING_NOTIFY_TOKEN` in the bot `.env` is the only credential accepted by `POST /api/training/notify`. The body is `{ "id": "<bd_f_training id>" }`. The bot loads the text from that row.
- The website sends the same secret as `MALCOM_TRAINING_NOTIFY_TOKEN`. Leaver role removal still uses `MALCOM_ADMIN_TOKEN` / `ADMIN_WEB_TOKEN`.
- The admin server stays on `127.0.0.1:3099` until the admin panel moves off localhost. A remote site needs `MALCOM_ADMIN_URL` to reach that process.
- One open request per person per kind, and one new request of that kind per hour. A repeat of the same open site request notifies the existing row instead of inserting another.
- Ping history for duplicate Discord posts is `data/training-request-notified.json` on the bot. It is not a database column.

## Quick Setup Checklist

1. Put initial role IDs in `.env`:
   - `MAINOP_ADMIN_ROLE_IDS=...`
   - `ZEUS_REQUIRED_ROLE_IDS=...`
   - `ARCHERON_PANEL_URL=...` and `ARCHERON_API_KEY=...` (for `/sendpbo`)
2. Start bot once to generate `data/botSettings.json` (if missing).
3. Open admin UI and adjust permissions in `Settings` as needed.
4. Validate by testing each privileged slash command with a role that should pass/fail.
