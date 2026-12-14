import { describe, expect, it } from 'vitest';
import { sha256HexSync } from './sha256-sync';

async function webCryptoHex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

describe('sha256HexSync', () => {
  it.each([
    '',
    'abc',
    '你好，世界',
    '{"item":{"content":"多字节内容","retryCount":0},"retainedVersions":[]}',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'a'.repeat(1000),
  ])('matches Web Crypto for %#', async input => {
    expect(sha256HexSync(input)).toBe(await webCryptoHex(input));
  });

  it('matches Web Crypto across multi-block payloads', async () => {
    const large = Array.from({ length: 4000 }, (_, index) => `记录-${index}-${index * 31}`).join('|');
    expect(sha256HexSync(large)).toBe(await webCryptoHex(large));
  });
});