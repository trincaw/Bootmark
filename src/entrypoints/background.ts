import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/sandbox';
import { createWebExtensionBookmarksApi, detectBrowserKind } from '../adapters/index.js';
import { GitHubProvider } from '../providers/index.js';
import { StateStore } from '../storage/state.js';
import type { BackgroundRequest } from '../background/messages.js';
import { FaviconLoader } from '../background/faviconLoader.js';
import { SyncScheduler } from '../background/scheduler.js';
import { SyncEngine } from '../background/syncEngine.js';

export default defineBackground(() => {
  const browserKind = detectBrowserKind();
  const bookmarksApi = createWebExtensionBookmarksApi(browser.bookmarks, browserKind);
  const store = new StateStore(browser.storage.local);
  const faviconLoader = new FaviconLoader({
    tabs: browser.tabs,
    windows: browser.windows,
  });

  const engine = new SyncEngine({
    bookmarks: bookmarksApi,
    store,
    createProvider: (settings) =>
      new GitHubProvider({
        repo: settings.repo,
        token: settings.token,
        branch: settings.branch || undefined,
      }),
    onBookmarksLoaded: (urls) => {
      faviconLoader.enqueue(urls);
    },
  });

  const scheduler = new SyncScheduler({
    engine,
    store,
    alarms: browser.alarms,
    bookmarkEvents: browser.bookmarks,
  });

  scheduler.registerListeners();

  browser.runtime.onInstalled.addListener((details) => {
    void scheduler.configurePeriodicAlarm();
    if (details.reason === 'install') {
      void browser.runtime.openOptionsPage?.().catch(() => {});
    }
  });

  browser.runtime.onStartup.addListener(() => {
    void scheduler.configurePeriodicAlarm();
    void engine.sync();
  });

  browser.runtime.onMessage.addListener((message: unknown) => {
    if (!message || typeof message !== 'object' || !('type' in message)) {
      return undefined;
    }
    return scheduler.handleMessage(message as BackgroundRequest);
  });

  void scheduler.configurePeriodicAlarm();
});
