import type { BootmarkSettings, SyncState } from '../storage/state.js';

export type BackgroundRequest =
  | { type: 'GET_STATUS' }
  | { type: 'SYNC_NOW' }
  | { type: 'CONFIRM_SYNC' }
  | { type: 'CANCEL_CONFIRMATION' }
  | { type: 'UNDO_LAST_SYNC' }
  | { type: 'TEST_CONNECTION'; settings?: Partial<BootmarkSettings> }
  | { type: 'SAVE_SETTINGS'; settings: Partial<BootmarkSettings> };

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
  | { ok: false; error: string; status?: StatusPayload };
