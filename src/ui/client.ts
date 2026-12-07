import { browser } from 'wxt/browser';
import type { BackgroundRequest, BackgroundResponse } from '../background/messages.js';

export {
  type FirstSyncChoiceCopy,
  formatFirstSyncChoiceCopy,
  formatRelativeTime,
  formatSyncStatusLabel,
  getSyncStatusBadgeTone,
} from './format.js';

export async function sendBackgroundMessage(request: BackgroundRequest): Promise<BackgroundResponse> {
  const response = await browser.runtime.sendMessage(request);
  return response as BackgroundResponse;
}
