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

## Standalone and managed mode

Standalone mode is the current Windows service install. It still reads `.env`, `data/botSettings.json`, and `data/roleMappings.json`. `npm run service:install` is unchanged.

Managed mode turns on only when `data/runtime.json` exists and `"managedBy"` is `"archeron"`. The Archeron local agent writes that file, starts `node game/dist/index.js`, and is the only caller of the localhost control API. Malcom does not enroll with the Archeron gateway and does not implement Archeron node certs or WSS.

When the agent launches Malcom:

- `MALCOM_PACKAGE_ROOT` is the instance game folder (`dist/`, `public/`, `prisma/`, `node_modules`, `package.json`)
- `MALCOM_DATA_DIR` is the instance root (`data/`, `logs/`, `runtime.json`)
- Package files resolve from `MALCOM_PACKAGE_ROOT`. If unset, Malcom walks up from the compiled file to `package.json`.
- Data files resolve from `MALCOM_DATA_DIR`. If unset, Malcom uses `process.cwd()`.

If those env vars are unset, both roots fall back so the current Windows service still works.

## Managed file contract

The agent writes these files before start.

`data/runtime.json`:

```json
{
  "managedBy": "archeron",
  "instanceId": "<uuid>",
  "discordToken": "<secret>",
  "discordClientId": "<id>",
  "databaseUrl": "<required only when a black-dagger guild is enabled>",
  "directUrl": "<optional>",
  "archeronPanelUrl": "https://host.archeronstudios.com",
  "archeronApiKey": "ask_…",
  "controlHost": "127.0.0.1",
  "controlPort": 3099,
  "controlToken": "<agent-generated>",
  "adminEnabled": false
}
```

`data/guilds.json` is the source of truth in managed mode:

```json
{
  "leaveWhenRemoved": true,
  "guilds": [
    {
      "id": "123",
      "profile": "black-dagger",
      "enabled": true,
      "botSettings": {},
      "roleMappings": {}
    },
    {
      "id": "456",
      "profile": "managed",
      "enabled": true,
      "botSettings": {},
      "roleMappings": {}
    }
  ]
}
```

Each guild has its own `botSettings` and `roleMappings`. Channel IDs and role IDs from one guild are never reused on another guild.

Profiles:

- `black-dagger`: role/nickname sync, ops, training, leaver, honeypot, reaction roles, `/sendpbo`. Requires `databaseUrl`.
- `managed`: slash commands plus guild-scoped honeypot, reaction roles, and logs. No BD database role sync, ops, training, or leaver.

In managed mode:

- Secrets come from `runtime.json`, not `.env`. Logs only say whether a secret is set.
- `BD_GUILD_ID` is not required.
- `DATABASE_URL` / `DIRECT_URL` come from `runtime.json` and from the process environment the agent sets.
- If any enabled guild is `black-dagger` and `databaseUrl` is missing, Malcom refuses to start.
- `ARCHERON_PANEL_URL` / `ARCHERON_API_KEY` come from `runtime.json`.
- After the agent writes new JSON, `POST /control/reload` picks it up without a full process restart when the Discord token and client id did not change. If the token or client id changed, Malcom exits non-zero and the agent must restart the process.
- The bot binds `controlHost`/`controlPort` from `runtime.json` (default `127.0.0.1:3099`) and never binds `0.0.0.0`.
- Admin HTML writes are disabled. The Archeron panel is the source of truth.

## Multi-guild behavior

Malcom may sit in more than one Discord server. It operates on guilds listed in config and ignores events from guilds that are not enabled.

- Slash commands are registered for every enabled configured guild.
- If a configured guild is missing, Malcom stays ready and reports it in status.
- On startup and reload, if `leaveWhenRemoved` is true, Malcom leaves guilds that are not in the enabled configured list.
- Discord bots cannot join uninvited. After a human invites the bot, Malcom manages that guild if it is in the configured list.

Invite URL:

`https://discord.com/oauth2/authorize?client_id=<clientId>&permissions=<needed>&scope=bot%20applications.commands`

`GET /control/status` returns the live invite URL.

## Localhost API

Control routes require `Authorization: Bearer <controlToken>`:

- `GET /control/health` → `{ ok, ready, discordReady }`
- `GET /control/status` → `{ ready, inviteUrl, joinedGuilds: [{ id, name }], configuredGuildIds, missingGuildIds }`
- `POST /control/reload` → reload JSON from disk
- `POST /control/guilds/leave` body `{ guildId }` → leave that guild

Discord action routes keep their current JSON:

- `POST /api/leaver/discharge` body `{ discordId, playerName, departureType, guildId? }`
- `POST /api/leaver/restore` body `{ discordId, playerName, guildId? }`
- `POST /api/training/notify` body `{ id, guildId? }`
- `POST /api/training/dm` body `{ discordId, content }`

Standalone auth stays `ADMIN_WEB_TOKEN` / `TRAINING_NOTIFY_TOKEN`. In managed mode those four action routes accept the control token.

If `guildId` is omitted on discharge, restore, or notify, Malcom applies the action to every enabled black-dagger guild. If no black-dagger guild is enabled, those routes return 409. One target guild returns the original response object. Multiple targets return `{ results: [...] }`.

Malcom writes `data/status.json` with the `/control/status` payload after ready and on guild join/leave.

## Discord intents and permissions

Privileged intents: Guild Members, Message Content.

Gateway intents: Guilds, Guild Members, Guild Messages, Guild Message Reactions, Message Content.

Invite permissions: Kick Members, Ban Members, Manage Channels, Add Reactions, View Channel, Send Messages, Manage Messages, Embed Links, Attach Files, Read Message History, Change Nickname, Manage Nicknames, Manage Roles.

## Release zip and GitHub Action

`node scripts/pack-release.mjs` builds `malcom-win-x64.zip` after `npm run build`. A tag `v*` runs `.github/workflows/release.yml`, which publishes:

- `https://github.com/Archeron-Studios/bd-malcom/releases/latest/download/malcom-win-x64.zip`
- `https://github.com/Archeron-Studios/bd-malcom/releases/latest/download/malcom-win-x64.zip.sha256`
- `https://github.com/Archeron-Studios/bd-malcom/releases/latest/download/malcom-release.json`

`malcom-release.json` is `{ version, url, sha256, publishedAt }`. Those URLs download without a GitHub login only after the repository releases are public.

Zip layout, extracted into `MALCOM_PACKAGE_ROOT`:

- `dist/index.js` and compiled JS
- `package.json` and `package-lock.json`
- `public/admin.html`
- `prisma/` and the generated Prisma client
- production `node_modules`
- no `.env`, no real secrets, no live `data/*.json`

The agent keeps instance data in `MALCOM_DATA_DIR`. Updates replace `game/` and keep `data/`.

bd-web still owns Prisma migrations. Malcom still does not migrate.
