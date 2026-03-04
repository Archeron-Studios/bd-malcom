# PBO Upload Commands

## Overview
This module provides Discord slash commands for uploading `.pbo` (PBO - Project Binary Object) files to the server.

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
Uploads a `.pbo` file to the server.

**Usage:**
```
/sendpbo file:<your-file.pbo>
```

**Parameters:**
- `file` (required): The `.pbo` file to upload

**Validation:**
- File must have `.pbo` extension
- Maximum file size: 100MB

**Storage:**
- Files are saved to: `temp/pbo_uploads/`
- Filename format: `{timestamp}_{original_filename}.pbo`

## File Storage

Uploaded files are stored in the directory specified by the `PBO_UPLOAD_DIR` environment variable.

**Default location:**
```
{project-root}/temp/pbo_uploads/
```

**Custom location (set in .env):**
```
PBO_UPLOAD_DIR=/your/custom/path
```

Each file is saved with a timestamp prefix to prevent naming conflicts.

## Examples

### Successful Upload
```
✅ PBO File Uploaded Successfully
File: my_mission.pbo
Size: 5.2 MB
Saved as: 1709568234000_my_mission.pbo
Uploaded by: User#1234
```

### Error Cases
- Invalid file type: `❌ Invalid file type! Only .pbo files are accepted.`
- File too large: `❌ File too large! Maximum file size is 100MB.`

## Notes
- The `temp/pbo_uploads/` directory is created automatically if it doesn't exist
- Filenames are sanitized to remove special characters
- All uploads are logged to the console
