# Bootmark

Cross-browser (Chrome & Firefox, MV3) bookmark synchronization using a private GitHub repository as the storage backend (`bookmarks.json` and `meta.json`).

## Setup

### 1. Create a Private GitHub Repository & Token

1. Create a **private** GitHub repository (e.g., `my-bookmarks`).
2. Create a [Fine-grained Personal Access Token (PAT)](https://github.com/settings/personal-access-tokens?page=1) scoped strictly to that single repository with:
   - **Contents:** Read and write
   - **Metadata:** Read-only *(required automatically by GitHub)*

### 2. Build the Extension

Requires Node.js and npm.

```bash
npm install

# Chrome (MV3 -> .output/chrome-mv3/)
npm run build

# Firefox (MV3, >= 128.0 -> .output/firefox-mv3/)
npm run build:firefox
```

Optional checks:

```bash
npm run typecheck
npm test
npm run test:coverage
```

### 3. Load & Connect in Your Browser

- **Chrome / Chromium:** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `.output/chrome-mv3`.
- **Firefox:** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on...**, and select `.output/firefox-mv3/manifest.json`.

Open the extension **Options** page:

1. Enter your repository as `owner/repo` and paste your Fine-grained PAT.
2. Click **Test Connection** to verify repository visibility and token permissions.
3. Choose an initial sync strategy (preview counts first, pull remote, push local, or merge) and click **Save & Sync Now**.

### 4. Add Another Profile (Setup Code)

Instead of repeating the GitHub setup on additional browsers or profiles:

1. In an already-configured profile, open **Options → Add Another Profile (Setup Code) → Generate Setup Code** and click **Generate Setup Code**.
2. Copy the resulting `bootmark1.…` setup code. Because no passphrase is used, treat it like a password (keep it in a password manager or private note, and delete temporary copies after setup).
3. In the new profile's **Options** page, paste the setup code under **Use Setup Code (New Profile)** and click **Apply Setup Code**. Each profile keeps its own unique Device ID and Device Name.

## Configurations

All settings and sync state are stored exclusively in `storage.local` (never synced via browser accounts).

| Setting | Default | Description |
| --- | --- | --- |
| **Repository** | — | Target GitHub repository in `owner/repo` format. |
| **Branch** | Repo default | Optional branch name; uses the repository's default branch when empty. |
| **Fine-grained PAT** | — | GitHub token stored locally only; requires `Contents: Read and write`. |
| **Initial Sync Approach** | Preview & ask | First-sync behavior: preview local/remote counts, pull remote, push local, or merge. |
| **Device Name / ID** | Auto-inferred / UUID | Human-readable label and read-only UUID used as the last-write-wins tiebreaker. |
| **Poll Interval** | `3` min (`1–5`) | Background MV3 alarm interval for `ETag` polling. Local edits also trigger a `5s` debounced sync. |
| **Mass-Delete Guard** | `20%` (`5–100%`) | Pauses sync for confirmation when deletions exceed this share of synced bookmarks. |
| **Load Bookmark Icons** | `true` | Opens muted background tabs for newly synced HTTP(S) bookmarks (max 100/batch, 2 concurrent, 10s timeout) so the browser caches favicons natively. |
| **Allow Public Repo** | `false` | Allows syncing to a public repository. Disabled by default to prevent exposing bookmarks. |
| **Strip `utm_*` Params** | `false` | Removes `utm_*` tracking query parameters from synced URLs. |
| **Strip Trailing Slashes** | `false` | Removes trailing slashes from synced HTTP/HTTPS URLs. |

## Limits

- **Firefox Android:** Not supported; Firefox Android does not expose the WebExtension `bookmarks` API.
- **Firefox-only metadata:** Tags, keywords, and bookmark descriptions/notes are not exposed by the standard WebExtension `bookmarks` API and are not synced.
- **Unsyncable items & separators:** Browser-internal or non-portable schemes (`place:`, `about:`, `chrome:`, `chrome-extension:`, `moz-extension:`, `edge:`, `opera:`, `vivaldi:`, `brave:`, `javascript:`, `data:`, `view-source:`, `resource:`, `jar:`) are skipped. Separators are preserved in the repository and skipped on browsers that do not support them (Chrome).
- **Root folder mapping:** Canonical roots (`toolbar`, `other`, `menu`, `mobile`) are mapped per browser; unsupported roots on a target browser (such as `menu` on Chrome) fall back to `other`.
- **Concurrent ordering:** Simultaneous reorders inside the same folder across devices are resolved deterministically on a best-effort basis.
- **GitHub API bounds:** Sync uses the GitHub Contents API with `ETag` polling and `sha` compare-and-swap writes; very large bookmark files or frequent edits are subject to GitHub REST rate limits and Contents API file size limits.
- **Native browser sync:** Can run alongside Chrome Sync or Firefox Sync, though disabling built-in bookmark sync is recommended if GitHub should be the sole source of truth.
