import { describe, expect, it } from 'vitest';
import {
  SETUP_CODE_PREFIX,
  SetupCodeError,
  createSetupCode,
  decodeSetupCode,
  setupPayloadToSettingsPatch,
} from '../../src/storage/setupCode.js';

describe('storage/setupCode', () => {
  it('encodes and decodes a setup code with checksum verification and whitespace tolerance', async () => {
    const code = await createSetupCode({
      repo: 'https://github.com/alice/my-bookmarks.git',
      token: '  github_pat_secret_123  ',
      branch: 'main',
      encryptionKey: 'future-e2e-key',
      allowPublicRepo: false,
      urlNormalizeOptions: {
        stripUtmParams: true,
        stripTrailingSlash: false,
      },
    });

    expect(code.startsWith(SETUP_CODE_PREFIX)).toBe(true);

    // Simulate line-wrapping / extra spaces from a notes app or password manager
    const wrapped = `  ${code.slice(0, 40)}\n  ${code.slice(40, 90)}\r\n${code.slice(90)}  `;
    const decoded = await decodeSetupCode(wrapped);

    expect(decoded).toEqual({
      v: 1,
      repo: 'alice/my-bookmarks',
      token: 'github_pat_secret_123',
      branch: 'main',
      encryptionKey: 'future-e2e-key',
      allowPublicRepo: false,
      urlNormalizeOptions: {
        stripUtmParams: true,
        stripTrailingSlash: false,
      },
    });

    expect(setupPayloadToSettingsPatch(decoded)).toEqual({
      repo: 'alice/my-bookmarks',
      token: 'github_pat_secret_123',
      branch: 'main',
      allowPublicRepo: false,
      urlNormalizeOptions: {
        stripUtmParams: true,
        stripTrailingSlash: false,
      },
    });
  });

  it('rejects corrupted or truncated setup codes via checksum', async () => {
    const code = await createSetupCode({ repo: 'alice/bookmarks', token: 'pat-1' });

    const flipAt = (s: string, idx: number) =>
      s.slice(0, idx) + (s[idx] === 'A' ? 'B' : 'A') + s.slice(idx + 1);

    // Flip a character inside the payload
    const tamperedPayload = flipAt(code, code.length - 5);
    await expect(decodeSetupCode(tamperedPayload)).rejects.toMatchObject({
      name: 'SetupCodeError',
      code: 'INVALID_FORMAT',
    });

    // Flip a character inside the checksum header
    const tamperedChecksum = flipAt(code, SETUP_CODE_PREFIX.length + 3);
    await expect(decodeSetupCode(tamperedChecksum)).rejects.toMatchObject({
      name: 'SetupCodeError',
      code: 'INVALID_FORMAT',
    });

    // Truncate
    await expect(decodeSetupCode(code.slice(0, -4))).rejects.toMatchObject({
      code: 'INVALID_FORMAT',
    });
  });

  it('rejects malformed, empty, or unsupported version setup codes', async () => {
    await expect(decodeSetupCode('')).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(decodeSetupCode('not-a-code')).rejects.toMatchObject({
      code: 'INVALID_FORMAT',
    });
    await expect(decodeSetupCode('bootmark2.AAAA')).rejects.toMatchObject({
      code: 'UNSUPPORTED_VERSION',
    });
    await expect(decodeSetupCode('bootmark1.')).rejects.toMatchObject({
      code: 'INVALID_FORMAT',
    });
    await expect(decodeSetupCode('bootmark1.!!!')).rejects.toMatchObject({
      code: 'INVALID_FORMAT',
    });
    await expect(decodeSetupCode('bootmark1.AQIDBA')).rejects.toMatchObject({
      code: 'INVALID_FORMAT',
    });

    // Packet with invalid binary version (v=2) and valid length
    const badVersion = new Uint8Array(32);
    badVersion[0] = 2;
    const b64 = Buffer.from(badVersion).toString('base64url');
    await expect(decodeSetupCode(`bootmark1.${b64}`)).rejects.toMatchObject({
      code: 'UNSUPPORTED_VERSION',
    });
  });

  it('validates repo and token on creation', async () => {
    await expect(createSetupCode({ repo: 'invalid-repo', token: 'pat' })).rejects.toBeInstanceOf(
      SetupCodeError
    );

    await expect(
      createSetupCode({ repo: 'alice/bookmarks', token: '   ' })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('resets branch to empty string in settings patch when omitted from payload', () => {
    const patch = setupPayloadToSettingsPatch({
      v: 1,
      repo: 'alice/bookmarks',
      token: 'pat-1',
    });
    expect(patch).toEqual({
      repo: 'alice/bookmarks',
      token: 'pat-1',
      branch: '',
    });
  });
});
