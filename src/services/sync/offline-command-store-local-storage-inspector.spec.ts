import { createHash } from 'node:crypto';
import { Injector, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';

import {
  OFFLINE_COMMAND_STORE_DB_NAME,
  OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
  LocalStorageOfflineCommandStore,
  getOfflineCommandStoreLocalStorageKey,
} from './offline-command-store';
import { buildRawLocalStorageOriginalEvidence } from '../data-safety-export-evidence';
import { DisasterBackupService } from '../disaster-backup.service';
import { LoggerService } from '../logger.service';
import { AuthService } from '../auth.service';
import { ThemeService } from '../theme.service';
import { UiStateService } from '../ui-state.service';
import { PreferenceService } from '../preference.service';
import { FocusPreferenceService } from '../focus-preference.service';
import { BlackBoxService } from '../black-box.service';
import { ConflictStorageService } from '../conflict-storage.service';
import { SupabaseClientService } from '../supabase-client.service';
import { ExternalSourceLinkService } from '../../app/core/external-sources/external-source-link.service';
import { ExternalSourceCacheService } from '../../app/core/external-sources/external-source-cache.service';

function sha256(raw: string): string {
  return createHash('sha256').update(new TextEncoder().encode(raw)).digest('hex');
}

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const storage = {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
    removeItem: vi.fn((key: string) => void values.delete(key)),
    clear: vi.fn(() => values.clear()),
    key: vi.fn((index: number) => Array.from(values.keys())[index] ?? null),
    get length() { return values.size; },
  } as unknown as Storage;
  return { storage, values };
}

function validEnvelope(): string {
  return JSON.stringify({
    schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION,
    projections: [], commands: [], audits: [], quarantine: [], conflictEvidence: [],
  });
}

function createBackupService(owner = 'user-1', fence = 'fence-1'): DisasterBackupService {
  return Injector.create({ providers: [
    { provide: DisasterBackupService, useClass: DisasterBackupService },
    { provide: LoggerService, useValue: { category: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } },
    { provide: AuthService, useValue: {
      currentUserId: vi.fn(() => owner),
      captureAuthIdentityFence: vi.fn(() => fence),
    } },
    { provide: ThemeService, useValue: { theme: signal('forest'), colorMode: signal('dark') } },
    { provide: UiStateService, useValue: { layoutDirection: signal('ltr'), floatingWindowPref: signal('auto') } },
    { provide: PreferenceService, useValue: { autoResolveConflicts: signal(false) } },
    { provide: FocusPreferenceService, useValue: { preferences: signal({}), getPreferences: vi.fn(() => ({})) } },
    { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
    { provide: ConflictStorageService, useValue: { readAllConflictEvidenceForExport: vi.fn(async () => ({ status: 'captured', entries: [] })) } },
    { provide: SupabaseClientService, useValue: { isConfigured: false, client: vi.fn(() => null) } },
    { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn(async () => undefined), activeLinksForTask: vi.fn(() => []) } },
    { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn(async () => []) } },
  ] }).get(DisasterBackupService);
}

describe('offline command store local-storage original inspection', () => {
  it('uses the exact default key and does not enumerate or write storage', () => {
    const raw = '{malformed "other-owner": true';
    const key = getOfflineCommandStoreLocalStorageKey();
    const { storage } = memoryStorage({ [key]: raw });
    const store = new LocalStorageOfflineCommandStore({ storage });

    const inspection = store.inspectLocalStorageEnvelope();

    expect(key).toBe(`${OFFLINE_COMMAND_STORE_DB_NAME}:local-storage`);
    expect(inspection).toMatchObject({ storageKey: key, present: true, raw, state: 'malformed-json' });
    expect(storage.key).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.clear).not.toHaveBeenCalled();
  });

  it('classifies absent, valid, malformed, unsupported and invalid shapes without throwing', () => {
    const cases: Array<[string | null, string]> = [
      [null, 'absent'],
      ['', 'malformed-json'],
      [validEnvelope(), 'valid'],
      [JSON.stringify({ schemaVersion: 999, projections: [] }), 'unsupported-schema'],
      [JSON.stringify({ schemaVersion: OFFLINE_COMMAND_STORE_SCHEMA_VERSION, projections: {} }), 'invalid-shape'],
    ];
    for (const [raw, expected] of cases) {
      const key = getOfflineCommandStoreLocalStorageKey('inspect-db');
      const { storage } = memoryStorage(raw === null ? {} : { [key]: raw });
      const store = new LocalStorageOfflineCommandStore({ storage, dbName: 'inspect-db' });
      expect(store.inspectLocalStorageEnvelope()).toEqual(expect.objectContaining({
        storageKey: key,
        present: raw !== null,
        raw,
        state: expected,
      }));
    }
  });

  it('builds exact-byte evidence without owner attribution or restorable claims', async () => {
    const raw = ' \n{"ownerUserId":"other-owner","name":"测试"}\t';
    const evidence = await buildRawLocalStorageOriginalEvidence({
      storageKey: `${OFFLINE_COMMAND_STORE_DB_NAME}:local-storage`,
      raw,
      valueType: 'invalid-shape',
      capturedAt: '2026-12-08T00:00:00.000Z',
    });

    expect(evidence).toEqual({
      schemaVersion: 1,
      exportKind: 'raw-local-storage-original',
      restorable: false,
      ownerProven: false,
      deviceScoped: true,
      storageKey: `${OFFLINE_COMMAND_STORE_DB_NAME}:local-storage`,
      raw,
      utf8ByteLength: new TextEncoder().encode(raw).length,
      sha256: sha256(raw),
      valueType: 'invalid-shape',
      capturedAt: '2026-12-08T00:00:00.000Z',
    });
    expect(evidence).not.toHaveProperty('ownerUserId');
  });

  it('hashes the raw UTF-8 bytes, not a parsed or normalized object', async () => {
    const raw = '{ "schemaVersion": 999, "label": "雪" }';
    const evidence = await buildRawLocalStorageOriginalEvidence({
      storageKey: 'exact-key',
      raw,
      valueType: 'unsupported-schema',
    });
    expect(evidence.sha256).toBe(sha256(raw));
    expect(evidence.sha256).not.toBe(sha256(JSON.stringify(JSON.parse(raw))));
    expect(evidence.utf8ByteLength).toBe(new TextEncoder().encode(raw).length);
  });

  it('returns a clearly non-restorable JSON blob for corrupt/future bytes without owner attribution', async () => {
    const key = getOfflineCommandStoreLocalStorageKey();
    const raw = '{"ownerUserId":"other-owner","future":true';
    localStorage.setItem(key, raw);
    const service = createBackupService();

    const result = await service.buildDeviceLocalOriginalBlob({ authFence: 'fence-1' });

    expect(result).not.toBeNull();
    expect(result!.blob.type).toBe('application/json');
    expect(result!.filename).toMatch(/^nanoflow-device-local-original-.+\.json$/);
    const evidence = JSON.parse(await result!.blob.text()) as Record<string, unknown>;
    expect(evidence).toMatchObject({
      schemaVersion: 1,
      exportKind: 'raw-local-storage-original',
      restorable: false,
      ownerProven: false,
      deviceScoped: true,
      storageKey: key,
      raw,
      valueType: 'malformed-json',
      utf8ByteLength: new TextEncoder().encode(raw).length,
      sha256: sha256(raw),
    });
    expect(evidence).not.toHaveProperty('ownerUserId');
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it('returns null for absent or valid envelopes and never claims success', async () => {
    const key = getOfflineCommandStoreLocalStorageKey();
    const service = createBackupService();
    localStorage.removeItem(key);
    await expect(service.buildDeviceLocalOriginalBlob({ authFence: 'fence-1' })).resolves.toBeNull();

    localStorage.setItem(key, validEnvelope());
    await expect(service.buildDeviceLocalOriginalBlob({ authFence: 'fence-1' })).resolves.toBeNull();
    expect(localStorage.getItem(key)).toBe(validEnvelope());
  });

  it('does not depend on current owner and fences auth changes before exposing bytes', async () => {
    const key = getOfflineCommandStoreLocalStorageKey();
    const raw = '{malformed';
    localStorage.setItem(key, raw);
    const ownerIndependent = createBackupService('user-2', 'fence-1');
    await expect(ownerIndependent.buildDeviceLocalOriginalBlob({ authFence: 'fence-1' })).resolves.not.toBeNull();

    const service = createBackupService('user-2', 'fence-2');
    await expect(service.buildDeviceLocalOriginalBlob({ authFence: 'fence-1' })).rejects.toThrow(/fence changed/i);
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it('rejects an auth-fence change during the read and preserves bytes', async () => {
    const key = getOfflineCommandStoreLocalStorageKey();
    const raw = '{malformed-during-read';
    localStorage.setItem(key, raw);
    let fence = 'fence-1';
    const service = createBackupService('user-2', fence);
    Object.assign(service['auth'] as unknown as Record<string, unknown>, {
      captureAuthIdentityFence: vi.fn(() => fence),
    });
    const nativeGetItem = localStorage.getItem.bind(localStorage);
    const getItem = vi.spyOn(localStorage, 'getItem').mockImplementation(function (this: Storage, storageKey: string) {
      if (storageKey === key) fence = 'fence-2';
      return nativeGetItem(storageKey);
    });

    try {
      await expect(service.buildDeviceLocalOriginalBlob({ authFence: 'fence-1' })).rejects.toThrow(/fence changed/i);
      expect(getItem).toHaveBeenCalledWith(key);
    } finally {
      getItem.mockRestore();
    }
    expect(localStorage.getItem(key)).toBe(raw);
  });
});
