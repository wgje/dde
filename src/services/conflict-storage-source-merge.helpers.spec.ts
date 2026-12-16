import { describe, expect, it } from 'vitest';
import { sha256HexSync } from '../utils/sha256-sync';
import { MAX_CONFLICT_RECORD_BYTES } from './conflict-storage-capacity.helpers';
import {
  createLegacySettledConflictMirrorFingerprint,
  createSettledConflictMirrorFingerprint,
  mergeConflictStorageSources,
} from './conflict-storage-source-merge.helpers';
import type { ConflictRecord } from './conflict-storage.helpers';

const MARKER_PREFIX = 'conflict-mirror-v1:sha256:';
const MARKER_PATTERN = /^conflict-mirror-v1:sha256:[0-9a-f]{64}$/;
const FIXED_MARKER_LENGTH = MARKER_PREFIX.length + 64;

function conflict(payload: string, overrides: Partial<ConflictRecord> = {}): ConflictRecord {
  return {
    projectId: 'proj-marker',
    ownerUserId: 'user-a',
    localProject: {
      id: 'proj-marker',
      name: payload,
      description: '',
      createdDate: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
      version: 1,
      tasks: [],
      connections: [],
    },
    conflictedAt: '2026-12-17T00:00:00.000Z',
    localVersion: 1,
    reason: 'version_mismatch',
    ...overrides,
  };
}

function nearCapacityConflict(filler: string): ConflictRecord {
  const targetBytes = MAX_CONFLICT_RECORD_BYTES - 512;
  const skeleton = conflict('');
  const skeletonBytes = new TextEncoder().encode(JSON.stringify(skeleton)).byteLength;
  return conflict(filler.repeat(targetBytes - skeletonBytes));
}

describe('conflict storage source merge settled markers', () => {
  it('hashes the legacy canonical text into a fixed-size versioned marker for a near-capacity project', () => {
    const record = nearCapacityConflict('L');
    const legacyFingerprint = createLegacySettledConflictMirrorFingerprint(record);
    const marker = createSettledConflictMirrorFingerprint(record);

    expect(new TextEncoder().encode(JSON.stringify(record)).byteLength)
      .toBe(MAX_CONFLICT_RECORD_BYTES - 512);
    expect(legacyFingerprint).toContain('L'.repeat(256));
    expect(marker).toMatch(MARKER_PATTERN);
    expect(marker).toHaveLength(FIXED_MARKER_LENGTH);
    expect(marker).toBe(`${MARKER_PREFIX}${sha256HexSync(legacyFingerprint)}`);
    expect(marker).not.toContain('LLLLLLLLLLLLLLLL');
  });

  it('keeps markers fixed-size and unique across distinct large conflict generations', () => {
    const generationSize = 2 * 1024 * 1024;
    const generations = ['A', 'B', 'C'].map(filler => {
      const skeleton = conflict('');
      const skeletonBytes = new TextEncoder().encode(JSON.stringify(skeleton)).byteLength;
      return conflict(filler.repeat(generationSize - skeletonBytes), {
        localVersion: filler.charCodeAt(0),
        conflictedAt: `2026-12-17T00:00:0${filler.charCodeAt(0) - 64}.000Z`,
      });
    });

    const markers = generations.map(createSettledConflictMirrorFingerprint);

    expect(new Set(markers).size).toBe(3);
    for (const marker of markers) {
      expect(marker).toMatch(MARKER_PATTERN);
      expect(marker).toHaveLength(FIXED_MARKER_LENGTH);
      expect(marker).not.toContain('AAAAAAAAAAAAAAAA');
      expect(marker).not.toContain('BBBBBBBBBBBBBBBB');
      expect(marker).not.toContain('CCCCCCCCCCCCCCCC');
    }
    expect(new TextEncoder().encode(JSON.stringify(markers)).byteLength).toBeLessThan(1024);
  });

  it('recognizes current and legacy canonical markers while suppressing matching fallback mirrors', () => {
    const original = conflict('Settled legacy conflict');
    const legacyMarker = createLegacySettledConflictMirrorFingerprint(original);
    const currentMarker = createSettledConflictMirrorFingerprint(original);
    const settled: ConflictRecord = {
      ...original,
      acknowledged: true,
      settledMirrorFingerprints: [legacyMarker],
    };
    const fallback: ConflictRecord = { ...original, acknowledged: false };

    const mergedLegacy = mergeConflictStorageSources(settled, fallback);
    const mergedCurrent = mergeConflictStorageSources({
      ...settled,
      settledMirrorFingerprints: [currentMarker],
    }, fallback);
    const mergedOwnLegacyRepresentation = mergeConflictStorageSources({
      ...settled,
      settledMirrorFingerprints: undefined,
    }, fallback);

    expect(mergedLegacy?.acknowledged).toBe(true);
    expect(mergedLegacy?.settledMirrorFingerprints).toEqual([legacyMarker]);
    expect(mergedCurrent?.acknowledged).toBe(true);
    expect(mergedOwnLegacyRepresentation?.acknowledged).toBe(true);
  });
});