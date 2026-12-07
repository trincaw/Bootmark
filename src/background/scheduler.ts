import {
  createSetupCode,
  decodeSetupCode,
  setupPayloadToSettingsPatch,
} from '../storage/setupCode.js';
import type { BootmarkSettings, StateStore } from '../storage/state.js';
import type { BackgroundRequest, BackgroundResponse } from './messages.js';
import type { SyncEngine } from './syncEngine.js';

export const PERIODIC_ALARM_NAME = 'bootmark-periodic-sync';
export const DEBOUNCE_ALARM_NAME = 'bootmark-debounced-sync';

export interface AlarmsApiLike {
  create(name: string, alarmInfo: { delayInMinutes?: number; periodInMinutes?: number; when?: number }): Promise<void> | void;
  clear(name: string): Promise<boolean> | boolean;
  onAlarm: {
    addListener(cb: (alarm: { name: string }) => void): void;
  };
}

export interface BookmarkEventsLike {
  onCreated: { addListener(cb: () => void): void };
  onRemoved: { addListener(cb: () => void): void };
  onChanged: { addListener(cb: () => void): void };
  onMoved: { addListener(cb: () => void): void };
  onChildrenReordered?: { addListener(cb: () => void): void };
}

export interface SchedulerDeps {
  engine: SyncEngine;
  store: StateStore;
  alarms: AlarmsApiLike;
  bookmarkEvents: BookmarkEventsLike;
  debounceMs?: number;
}

/**
 * Registers MV3 alarm scheduling, debounced bookmark event listeners,
 * and UI message handlers.
 */
export class SyncScheduler {
  private readonly engine: SyncEngine;
  private readonly store: StateStore;
  private readonly alarms: AlarmsApiLike;
  private readonly bookmarkEvents: BookmarkEventsLike;
  private readonly debounceMs: number;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: SchedulerDeps) {
    this.engine = deps.engine;
    this.store = deps.store;
    this.alarms = deps.alarms;
    this.bookmarkEvents = deps.bookmarkEvents;
    this.debounceMs = deps.debounceMs ?? 5000;
  }

  async configurePeriodicAlarm(settings?: BootmarkSettings): Promise<void> {
    const active = settings ?? (await this.store.getSettings());
    await this.alarms.clear(PERIODIC_ALARM_NAME);
    const periodInMinutes = Math.max(1, Math.min(5, active.syncIntervalMinutes));
    await this.alarms.create(PERIODIC_ALARM_NAME, { periodInMinutes });
  }

  scheduleDebouncedSync(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.engine.sync();
    }, this.debounceMs);

    // Also set a short MV3 alarm backup in case the worker sleeps before setTimeout fires
    void this.alarms.create(DEBOUNCE_ALARM_NAME, {
      when: Date.now() + Math.max(this.debounceMs, 1000),
    });
  }

  private handleBookmarkMutation = (): void => {
    if (this.engine.isApplying()) {
      return;
    }
    void this.engine.markDirty().then(() => {
      this.scheduleDebouncedSync();
    });
  };

  registerListeners(): void {
    this.bookmarkEvents.onCreated.addListener(this.handleBookmarkMutation);
    this.bookmarkEvents.onRemoved.addListener(this.handleBookmarkMutation);
    this.bookmarkEvents.onChanged.addListener(this.handleBookmarkMutation);
    this.bookmarkEvents.onMoved.addListener(this.handleBookmarkMutation);
    this.bookmarkEvents.onChildrenReordered?.addListener(this.handleBookmarkMutation);

    this.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === PERIODIC_ALARM_NAME || alarm.name === DEBOUNCE_ALARM_NAME) {
        void this.engine.sync();
      }
    });
  }

  async handleMessage(msg: BackgroundRequest): Promise<BackgroundResponse> {
    try {
      switch (msg.type) {
        case 'GET_STATUS': {
          const [settings, state] = await Promise.all([
            this.store.getSettings(),
            this.store.getState(),
          ]);
          return { ok: true, status: { settings, state } };
        }
        case 'SYNC_NOW': {
          await this.engine.sync({
            force: true,
            firstSyncStrategy: msg.firstSyncStrategy,
          });
          const [settings, state] = await Promise.all([
            this.store.getSettings(),
            this.store.getState(),
          ]);
          return { ok: true, status: { settings, state } };
        }
        case 'CONFIRM_SYNC': {
          await this.engine.sync({
            force: true,
            confirmFirstSync: true,
            confirmMassDelete: true,
            firstSyncStrategy: msg.strategy,
          });
          const [settings, state] = await Promise.all([
            this.store.getSettings(),
            this.store.getState(),
          ]);
          return { ok: true, status: { settings, state } };
        }
        case 'CANCEL_CONFIRMATION': {
          const state = await this.engine.cancelConfirmation();
          const settings = await this.store.getSettings();
          return { ok: true, status: { settings, state } };
        }
        case 'UNDO_LAST_SYNC': {
          await this.engine.undoLastSync();
          const [settings, state] = await Promise.all([
            this.store.getSettings(),
            this.store.getState(),
          ]);
          return { ok: true, status: { settings, state } };
        }
        case 'TEST_CONNECTION': {
          const connection = await this.engine.testConnection(msg.settings);
          return { ok: true, connection };
        }
        case 'SAVE_SETTINGS': {
          const settings = await this.store.saveSettings(msg.settings);
          await this.configurePeriodicAlarm(settings);
          let state = await this.store.getState();
          if ('firstSyncStrategy' in msg && state.baseTree === null) {
            state = await this.store.updateState({
              firstSyncStrategy: msg.firstSyncStrategy ?? null,
            });
          }
          return { ok: true, status: { settings, state } };
        }
        case 'EXPORT_SETUP_CODE': {
          const saved = await this.store.getSettings();
          const effective = {
            ...saved,
            ...msg.settings,
            repo: (msg.settings?.repo ?? saved.repo).trim(),
            branch: (msg.settings?.branch ?? saved.branch).trim(),
            token: (msg.settings?.token ?? saved.token).trim(),
            allowPublicRepo: msg.settings?.allowPublicRepo ?? saved.allowPublicRepo,
            urlNormalizeOptions: {
              ...saved.urlNormalizeOptions,
              ...msg.settings?.urlNormalizeOptions,
            },
          };
          const setupCode = await createSetupCode(effective);
          return { ok: true, setupCode };
        }
        case 'IMPORT_SETUP_CODE': {
          const decoded = await decodeSetupCode(msg.code);
          const previous = await this.store.getSettings();
          const settings = await this.store.saveSettings(setupPayloadToSettingsPatch(decoded));
          await this.configurePeriodicAlarm(settings);
          const repoChanged = Boolean(previous.repo && previous.repo !== settings.repo);
          let state = repoChanged
            ? await this.store.resetSyncState()
            : await this.store.getState();
          if (state.lastStatus === 'unconfigured' && settings.repo && settings.token) {
            state = await this.store.updateState({
              lastStatus: 'idle',
              lastError: null,
            });
          }
          return { ok: true, status: { settings, state } };
        }
      }
    } catch (err) {
      const [settings, state] = await Promise.all([
        this.store.getSettings(),
        this.store.getState(),
      ]);
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        status: { settings, state },
      };
    }
  }
}
