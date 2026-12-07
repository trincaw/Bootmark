# Bootmark

Cross-browser (Chrome & Firefox, MV3) bookmark synchronization using a user-provided private GitHub repository as the storage backend.

> **Status:** Milestones M0–M4 (pure core sync engine, Chrome/Firefox bookmark adapters, GitHub Contents provider, MV3 background scheduler, and Popup/Options UI with first-sync preview, mass-delete guard, and undo) are implemented and building for both Chrome and Firefox MV3. M5–M6 features (history tab, selective sync, E2E encryption, OAuth device flow) are upcoming.

## Development & Testing

```bash
# Install dependencies
npm install

# Typecheck
npm run typecheck

# Run unit & property-based tests
npm test

# Run tests with coverage report
npm run test:coverage
```

### Core Library Usage (`src/core`)

```ts
import {
  createEmptyTree,
  diffTrees,
  mergeTrees,
  parseTree,
  serializeTree,
} from './src/core/index.js';

const base = createEmptyTree();
const merged = mergeTrees(base, localTree, remoteTree);
const diff = diffTrees(base, merged.tree);
const json = serializeTree(merged.tree);
const roundtripped = parseTree(json);
```

## Extension Setup (once UI/background milestones are built)

1. **Create a private GitHub repository** (e.g. `my-bookmarks`). Bootmark refuses to sync to public repositories by default.
2. **Create a Fine-grained Personal Access Token (PAT)** scoped strictly to that single repository with **Contents: Read and write** permission.
https://github.com/settings/personal-access-tokens?page=1
- Contents read/write
- Metadata read only
3. **Build the extension** (available once extension entrypoints are added in M3/M4):
   ```bash
   # Chrome (MV3)
   npm run build

   # Firefox (MV3)
   npm run build:firefox
   ```
4. **Load & configure**:
   - Load the generated bundle from `.output/` in Chrome (`chrome://extensions` → *Load unpacked*) or Firefox (`about:debugging` → *Load Temporary Add-on*).
   - Open the extension options, enter your `owner/repo` and PAT (stored only in `storage.local`), review the first-sync dry-run preview, and sync.

## Architecture (Planned)

- `src/core/` — Pure TypeScript model, root/URL normalization, deterministic JSON serialization, tree diffing, and 3-way merge (edit-wins-over-delete, LWW per field).
- `src/adapters/` — Browser bookmark tree ↔ canonical tree mapping (`toolbar`, `other`, `menu`, `mobile`) and `browserId ↔ syncId` store.
- `src/providers/` — GitHub Contents API client (`ETag` polling, `sha` compare-and-swap writes).
- `src/background/` — MV3 scheduler, alarms, debounced listeners, and sync lock.
- `src/ui/` — Popup status/manual sync and options page.

## Known Limits

- **Firefox Android** does not expose the `bookmarks` WebExtension API.
- **Firefox tags, keywords, and descriptions** are not exposed by the standard WebExtension `bookmarks` API.
- **Concurrent ordering** within the same folder is deterministic best-effort.
- **Unsyncable items** (`place:`, `about:`, `chrome://`, separators on Chrome) are preserved in the repository and skipped on incompatible browsers.
