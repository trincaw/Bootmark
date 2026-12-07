import type { UrlNormalizeOptions } from '../core/index.js';
import { parseRepoSlug } from '../providers/github.js';
import type { BootmarkSettings } from './state.js';

export const SETUP_CODE_PREFIX = 'bootmark1.';

const FORMAT_VERSION = 1;
const CHECKSUM_BYTES = 4;
const HEADER_BYTES = 1 + CHECKSUM_BYTES;

export type SetupCodeErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_FORMAT'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_PAYLOAD';

export class SetupCodeError extends Error {
  readonly code: SetupCodeErrorCode;

  constructor(code: SetupCodeErrorCode, message: string) {
    super(message);
    this.name = 'SetupCodeError';
    this.code = code;
  }
}

export interface ProfileSetupPayload {
  v: 1;
  repo: string;
  token: string;
  branch?: string;
  encryptionKey?: string;
  allowPublicRepo?: boolean;
  urlNormalizeOptions?: UrlNormalizeOptions;
}

export type SetupCodeInput = Pick<BootmarkSettings, 'repo' | 'token'> &
  Partial<Pick<BootmarkSettings, 'branch' | 'allowPublicRepo' | 'urlNormalizeOptions'>> & {
    encryptionKey?: string;
  };

function getCrypto(): Crypto {
  if (!globalThis.crypto?.subtle) {
    throw new SetupCodeError('INVALID_INPUT', 'Web Crypto API is not available in this environment.');
  }
  return globalThis.crypto;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toBase64Url(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(input) || input.length % 4 === 1) {
    throw new SetupCodeError('INVALID_FORMAT', 'Setup code contains invalid characters.');
  }
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new SetupCodeError('INVALID_FORMAT', 'Setup code is not valid base64url.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function normalizeRepoOrThrow(rawRepo: string, code: SetupCodeErrorCode): string {
  try {
    const parsed = parseRepoSlug(rawRepo);
    return `${parsed.owner}/${parsed.repo}`;
  } catch (err) {
    throw new SetupCodeError(code, err instanceof Error ? err.message : 'Invalid repository.');
  }
}

async function computeChecksum(version: number, payloadBytes: Uint8Array): Promise<Uint8Array> {
  const input = new Uint8Array(1 + payloadBytes.length);
  input[0] = version;
  input.set(payloadBytes, 1);
  const digest = new Uint8Array(
    await getCrypto().subtle.digest('SHA-256', toArrayBuffer(input))
  );
  return digest.subarray(0, CHECKSUM_BYTES);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function validatePayload(raw: unknown): ProfileSetupPayload {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SetupCodeError('INVALID_PAYLOAD', 'Setup code payload must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 1) {
    throw new SetupCodeError('UNSUPPORTED_VERSION', 'Unsupported setup code payload version.');
  }
  if (typeof obj.repo !== 'string' || obj.repo.trim().length === 0) {
    throw new SetupCodeError('INVALID_PAYLOAD', 'Setup code is missing a repository.');
  }
  const repo = normalizeRepoOrThrow(obj.repo, 'INVALID_PAYLOAD');

  if (typeof obj.token !== 'string' || obj.token.trim().length === 0) {
    throw new SetupCodeError('INVALID_PAYLOAD', 'Setup code is missing a GitHub token.');
  }
  const token = obj.token.trim();

  const payload: ProfileSetupPayload = { v: 1, repo, token };

  if (obj.branch !== undefined) {
    if (typeof obj.branch !== 'string') {
      throw new SetupCodeError('INVALID_PAYLOAD', 'Setup code branch must be a string.');
    }
    const branch = obj.branch.trim();
    if (branch) {
      payload.branch = branch;
    }
  }

  if (obj.encryptionKey !== undefined) {
    if (typeof obj.encryptionKey !== 'string') {
      throw new SetupCodeError('INVALID_PAYLOAD', 'Setup code encryptionKey must be a string.');
    }
    const encryptionKey = obj.encryptionKey.trim();
    if (encryptionKey) {
      payload.encryptionKey = encryptionKey;
    }
  }

  if (obj.allowPublicRepo !== undefined) {
    if (typeof obj.allowPublicRepo !== 'boolean') {
      throw new SetupCodeError('INVALID_PAYLOAD', 'Setup code allowPublicRepo must be a boolean.');
    }
    payload.allowPublicRepo = obj.allowPublicRepo;
  }

  if (obj.urlNormalizeOptions !== undefined) {
    if (
      obj.urlNormalizeOptions === null ||
      typeof obj.urlNormalizeOptions !== 'object' ||
      Array.isArray(obj.urlNormalizeOptions)
    ) {
      throw new SetupCodeError(
        'INVALID_PAYLOAD',
        'Setup code urlNormalizeOptions must be an object.'
      );
    }
    const norm = obj.urlNormalizeOptions as Record<string, unknown>;
    if (
      (norm.stripUtmParams !== undefined && typeof norm.stripUtmParams !== 'boolean') ||
      (norm.stripTrailingSlash !== undefined && typeof norm.stripTrailingSlash !== 'boolean')
    ) {
      throw new SetupCodeError(
        'INVALID_PAYLOAD',
        'Setup code urlNormalizeOptions flags must be booleans.'
      );
    }
    payload.urlNormalizeOptions = {
      stripUtmParams: Boolean(norm.stripUtmParams),
      stripTrailingSlash: Boolean(norm.stripTrailingSlash),
    };
  }

  return payload;
}

/**
 * Encodes profile connection settings into a checksummed setup code (`bootmark1.<base64url>`).
 */
export async function createSetupCode(input: SetupCodeInput): Promise<string> {
  const repo = normalizeRepoOrThrow(input.repo, 'INVALID_INPUT');
  const token = input.token.trim();
  if (!token) {
    throw new SetupCodeError('INVALID_INPUT', 'GitHub personal access token is required.');
  }

  const payload: ProfileSetupPayload = {
    v: 1,
    repo,
    token,
  };
  const branch = input.branch?.trim();
  if (branch) {
    payload.branch = branch;
  }
  const encryptionKey = input.encryptionKey?.trim();
  if (encryptionKey) {
    payload.encryptionKey = encryptionKey;
  }
  if (input.allowPublicRepo !== undefined) {
    payload.allowPublicRepo = input.allowPublicRepo;
  }
  if (input.urlNormalizeOptions !== undefined) {
    payload.urlNormalizeOptions = {
      stripUtmParams: Boolean(input.urlNormalizeOptions.stripUtmParams),
      stripTrailingSlash: Boolean(input.urlNormalizeOptions.stripTrailingSlash),
    };
  }

  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const checksum = await computeChecksum(FORMAT_VERSION, payloadBytes);

  const packet = new Uint8Array(HEADER_BYTES + payloadBytes.length);
  packet[0] = FORMAT_VERSION;
  packet.set(checksum, 1);
  packet.set(payloadBytes, HEADER_BYTES);

  return `${SETUP_CODE_PREFIX}${toBase64Url(packet)}`;
}

/**
 * Decodes and validates a setup code produced by `createSetupCode`.
 */
export async function decodeSetupCode(code: string): Promise<ProfileSetupPayload> {
  if (typeof code !== 'string' || code.trim().length === 0) {
    throw new SetupCodeError('INVALID_INPUT', 'Setup code is required.');
  }

  // Strip whitespace/newlines introduced when copying through notes apps or password managers
  const compact = code.replace(/\s+/g, '');
  const versionMatch = /^bootmark(\d+)\./.exec(compact);
  if (!versionMatch) {
    throw new SetupCodeError(
      'INVALID_FORMAT',
      'Invalid setup code format. Expected a code starting with "bootmark1.".'
    );
  }
  if (versionMatch[1] !== String(FORMAT_VERSION)) {
    throw new SetupCodeError(
      'UNSUPPORTED_VERSION',
      `Unsupported setup code version (${versionMatch[1]}).`
    );
  }

  const encoded = compact.slice(SETUP_CODE_PREFIX.length);
  if (!encoded) {
    throw new SetupCodeError('INVALID_FORMAT', 'Setup code is empty.');
  }

  const packet = fromBase64Url(encoded);
  if (packet.length < HEADER_BYTES + 2) {
    throw new SetupCodeError('INVALID_FORMAT', 'Setup code is truncated or malformed.');
  }

  if (packet[0] !== FORMAT_VERSION) {
    throw new SetupCodeError(
      'UNSUPPORTED_VERSION',
      `Unsupported binary setup code version (${packet[0]}).`
    );
  }

  const providedChecksum = packet.subarray(1, HEADER_BYTES);
  const payloadBytes = packet.subarray(HEADER_BYTES);
  const expectedChecksum = await computeChecksum(FORMAT_VERSION, payloadBytes);

  if (!constantTimeEqual(providedChecksum, expectedChecksum)) {
    throw new SetupCodeError('INVALID_FORMAT', 'Setup code is corrupted or incomplete.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    throw new SetupCodeError('INVALID_PAYLOAD', 'Setup code does not contain valid JSON.');
  }

  return validatePayload(parsed);
}

/**
 * Converts a decoded setup payload into a `BootmarkSettings` patch, preserving per-profile identity fields.
 */
export function setupPayloadToSettingsPatch(
  payload: ProfileSetupPayload
): Partial<BootmarkSettings> {
  return {
    repo: payload.repo,
    token: payload.token,
    branch: payload.branch ?? '',
    ...(payload.allowPublicRepo !== undefined ? { allowPublicRepo: payload.allowPublicRepo } : {}),
    ...(payload.urlNormalizeOptions !== undefined
      ? { urlNormalizeOptions: payload.urlNormalizeOptions }
      : {}),
  };
}
