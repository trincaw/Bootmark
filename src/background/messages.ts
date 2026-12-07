import type { BootmarkSettings, FirstSyncStrategy, SyncState } from '../storage/state.js';

export type BackgroundRequest =
  | { type: 'GET_STATUS' }
  | { type: 'SYNC_NOW'; firstSyncStrategy?: FirstSyncStrategy }
  | { type: 'CONFIRM_SYNC'; strategy?: FirstSyncStrategy }
  | { type: 'CANCEL_CONFIRMATION' }
  | { type: 'UNDO_LAST_SYNC' }
  | { type: 'TEST_CONNECTION'; settings?: Partial<BootmarkSettings> }
  | {
      type: 'SAVE_SETTINGS';
      settings: Partial<BootmarkSettings>;
      firstSyncStrategy?: FirstSyncStrategy | null;
    }
  | {
      type: 'EXPORT_SETUP_CODE';
      settings?: Partial<BootmarkSettings>;
    }
  | {
      type: 'IMPORT_SETUP_CODE';
      code: string;
    };

export interface StatusPayload {
  settings: BootmarkSettings;
  state: SyncState;
}

export interface TestConnectionResult {
  ok: boolean;
  fullName?: string;
  isPrivate?: boolean;
  defaultBranch?: string;
  error?: string;
}

export type BackgroundResponse =
  | { ok: true; status: StatusPayload }
  | { ok: true; connection: TestConnectionResult }
  | { ok: true; setupCode: string }
  | { ok: false; error: string; status?: StatusPayload };
