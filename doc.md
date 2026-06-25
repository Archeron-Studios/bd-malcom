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

## Runtime Source of Truth

After first boot, permissions are read from:
- `data/botSettings.json` -> `permissions.mainOpAdminRoleIds`
- `data/botSettings.json` -> `permissions.zeusRequiredRoleIds`

The admin web UI (`Settings` tab) updates those values via `/api/settings`.

## Privileged Slash Commands

### Requires `mainOpAdminRoleIds`
- `/forcesync`
- `/mainop`

### Requires `zeusRequiredRoleIds`
- `/uploadpbo`
- `/sendpbo`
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

## Quick Setup Checklist

1. Put initial role IDs in `.env`:
   - `MAINOP_ADMIN_ROLE_IDS=...`
   - `ZEUS_REQUIRED_ROLE_IDS=...`
2. Start bot once to generate `data/botSettings.json` (if missing).
3. Open admin UI and adjust permissions in `Settings` as needed.
4. Validate by testing each privileged slash command with a role that should pass/fail.
