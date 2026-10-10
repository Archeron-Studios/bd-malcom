# PBO Upload Commands

## Overview
This module provides Discord slash commands for uploading mission `.pbo` (PBO - Project Binary Object) files straight onto an Arma 3 server through the Archeron panel API.

Both commands (and the `/sendpbo` server list) require one of the roles in `permissions.zeusRequiredRoleIds` or `permissions.pboUploadRoleIds` (admin UI: "Extra PBO upload roles").

## Commands

### `/uploadpbo`
Displays instructions on how to upload a PBO file.

**Usage:**
```
/uploadpbo
```

**Response:**
- Sends an embed with upload instructions
- Includes an information button

### `/sendpbo`
Uploads a `.pbo` file to the chosen Arma 3 server.

**Usage:**
```
/sendpbo file:<your-file.pbo> server:<pick from list>
```

**Parameters:**
- `file` (required): The `.pbo` file to upload
- `server` (required): The server to upload to. Start typing to search by server or node name; the list comes from the panel (`GET /api/v1/instances`), so new servers appear without a rebuild. Offline nodes are marked `(offline)`. If you type a name instead of picking, an exact (case-insensitive) name match is used.

**Validation:**
- File must have `.pbo` extension
- Maximum file size: 100MB

**Upload:**
- The bot downloads the attachment from Discord, then uploads it to the panel in 2 MB chunks with a sha256 checksum
- The reply shows progress about every 10%
- A mission with the same file name on that server is replaced
- If the upload fails after it started, the bot asks the panel once to cancel it and delete the partial file (older agents remove it after 30 minutes instead); the user always sees the original error
- The panel's activity log credits the Discord user (`X-Uploaded-By`)

## Configuration

Set these in `.env` (never in `data/*.json`):

```
ARCHERON_PANEL_URL=https://panel.example.com
ARCHERON_API_KEY=ask_...
```

- `ARCHERON_PANEL_URL`: panel base URL, no trailing slash
- `ARCHERON_API_KEY`: panel API key (starts with `ask_`); it decides which servers show up in the list

If either is missing, `/sendpbo` replies that mission upload isn't configured. The server list is cached for about 60 seconds.

## Examples

### Successful Upload
```
PBO File Uploaded Successfully
File: my_mission.Altis.pbo
Size: 5.2 MB
Server: Main Server
Replaced any existing mission with the same file name on that server.
Uploaded by: user
```

### Error Cases
- Invalid file type: `Invalid file type! Only .pbo files are accepted.`
- File too large: `File too large! Maximum file size is 100MB.`
- Unknown server: `Unknown server X. Start typing in the server option and pick one from the list.`
- Panel errors show the panel's message, e.g. node offline (409), bad or revoked API key (401), server not found (404), rate limited (429)
