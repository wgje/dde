/**
 * DockSnapshotPersistenceService
 * 快照的序列化/反序列化、normalize、本地 IDB 持久化。
 * 从 DockEngineService 中提取，解耦数据持久化与业务状态逻辑。
 */
import { Injectable, inject } from '@angular/core';
import { PARKING_CONFIG } from '../config/parking.config';
import { AUTH_CONFIG } from '../config/auth.config';
import { ErrorCodes } from '../utils/result';

import {
  CURRENT_DOCK_SNAPSHOT_VERSION,
  DailySlotEntry,
  DockEntry,
  DockPendingDecision,
  DockRuleDecision,
  DockRuleDecisionType,
  DockSessionState,
  DockSnapshot,
  FocusSessionState,
  HighLoadCounter,
  RecommendationGroupType,
  fromLegacySessionState,
  type LegacyFocusSessionState,
} from '../models/parking-dock';
import { LoggerService } from './logger.service';
import { del, get, update } from 'idb-keyval';
import { TimerHandle } from '../utils/timer-handle';
import { normalizeDockSnapshotEntry } from './dock-snapshot-entry-normalization.helpers';
import { canonicalizePersistedValue } from './action-queue-identity.helpers';
import { focusRecoveryComparisonSignature } from './focus-conflict-archive.helpers';
import {
  focusCloseOperationId,
  isTerminalDockSnapshot,
  isValidFocusCloseJournalEntry,
  latestTerminalSnapshotEvidence,
  mergeFocusCloseJournalEntries,
  mergeFocusCloseJournalOnSnapshotWrite,
  readFocusCloseSettlementEntries,
  terminalDockFingerprint,
  type ConfirmedTerminalSnapshot,
  type FocusCloseSettlement,
  samePersistedFocusValue,
  validFocusCloseJournalEntries,
  type DockFocusCloseJournalEntry,
  type DockSnapshotWithLocalMetadata,
} from './dock-focus-close-journal.helpers';
import {
  beginLocalBackupUiRestoreWriter,
  type LocalBackupUiRestoreWriterHandle,
} from './local-backup-ui-restore-writer-quiescence-tracker';

const LOCAL_IDB_KEY_PREFIX = 'nanoflow.focus-session.v5';
// 持久化防抖 500ms（原 120ms 太激进，动画期间信号频繁变化导致
// JSON.stringify 阻塞动画帧；500ms 覆盖大多数连续动画周期）
const LOCAL_PERSIST_DEBOUNCE_MS = 500;

/** normalize 函数运行时所需的上下文（由 DockEngine 提供） */
export interface SnapshotNormalizeContext {
  muteWaitTone: boolean;
  todayDateKey: string;
  buildOverflowMeta: (entries: DockEntry[]) => { comboSelectOverflow: number; backupOverflow: number };
}

interface PersistedSnapshotCandidate {
  snapshot: DockSnapshot;
  source: 'idb-current' | 'idb-anonymous' | 'legacy-current' | 'legacy-anonymous';
}

interface DockSnapshotQueueReceipt {
  ownerUserId: string;
  sessionId: string;
  operationId: string;
}

export type { DockFocusCloseJournalEntry } from './dock-focus-close-journal.helpers';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable({
  providedIn: 'root',
})
export class DockSnapshotPersistenceService {
  private readonly logger = inject(LoggerService).category('DockSnapshotPersistence');
  private readonly localPersistTimer = new TimerHandle();
  /** 序列化 IDB 写入：上一次写入完成后才启动下一次 */
  private persistChain: Promise<void> = Promise.resolve();
  /** 待执行的本地持久化任务，用于卸载前同步写入影子快照 */
  private pendingLocalPersist: {
    snapshotFn: () => DockSnapshot;
    userId: string | null;
    trackTerminalPush: boolean;
  } | null = null;
  private pendingWriter: { ownerUserId: string; handle: LocalBackupUiRestoreWriterHandle } | null = null;
  private readonly restoredDirtyTerminalOwners = new WeakMap<DockSnapshot, string>();
  private readonly restoredShadowBaselines = new WeakMap<DockSnapshot, ConfirmedTerminalSnapshot>();
  private readonly restoredQueueReceipts = new WeakMap<DockSnapshot, DockSnapshotQueueReceipt>();
  private readonly focusCloseJournalsByOwner = new Map<string, DockFocusCloseJournalEntry[]>();
  private readonly pendingCloudTerminalBaselines = new Map<string, ConfirmedTerminalSnapshot>();

  rememberConfirmedTerminalSnapshot(userId: string, snapshot: DockSnapshot): void {
    const sessionId = snapshot.session.focusSessionId;
    if (userId === AUTH_CONFIG.LOCAL_MODE_USER_ID || !sessionId || !isTerminalDockSnapshot(snapshot)
      || !Number.isFinite(Date.parse(snapshot.savedAt))) return;
    this.pendingCloudTerminalBaselines.set(userId, {
      kind: 'focus-terminal-cloud-baseline',
      schemaVersion: 1,
      ownerUserId: userId,
      sessionId,
      savedAt: snapshot.savedAt,
      fingerprint: terminalDockFingerprint(snapshot),
    });
  }

  // ─── Local IDB Persistence ───────────────────

  /** Attach the committed operation only if this exact snapshot is still durable. */
  async recordQueuedSnapshot(userId: string, snapshot: DockSnapshot, operationId: string): Promise<void> {
    const sessionId = snapshot.session.focusSessionId;
    if (!sessionId) return;
    let writer: LocalBackupUiRestoreWriterHandle | null = null;
    try {
      writer = this.beginStandaloneWriter(userId);
      const expected = canonicalizePersistedValue(snapshot);
      await update<DockSnapshotWithLocalMetadata | undefined>(this.localCacheKey(userId), current => {
        if (!current) return current;
        const { localQueueReceipt, localFocusCloseJournal, localPendingTerminalPush, ...stored } = current;
        if ((localQueueReceipt && !localPendingTerminalPush) || canonicalizePersistedValue(stored) !== expected) return current;
        return {
          ...stored,
          ...(localFocusCloseJournal !== undefined ? { localFocusCloseJournal } : {}),
          localQueueReceipt: { ownerUserId: userId, sessionId, operationId },
        };
      });
    } catch (error) {
      this.logger.warn('Focus queue receipt could not be attached to the local snapshot', error);
    } finally {
      writer?.release();
    }
  }

  async settleCoveredTerminalPush(userId: string, snapshot: DockSnapshot, confirmedBaseline?: DockSnapshot): Promise<boolean> {
    let writer: LocalBackupUiRestoreWriterHandle | null = null;
    try {
      writer = this.beginStandaloneWriter(userId);
      let covered = false;
      await update<DockSnapshotWithLocalMetadata | undefined>(this.localCacheKey(userId), current => {
        if (!current) return current;
        const { localPendingTerminalPush, localFocusCloseJournal, localQueueReceipt, ...stored } = current;
        if (!samePersistedFocusValue(snapshot, stored) || validFocusCloseJournalEntries(localFocusCloseJournal, userId)
          .some(entry => entry.sessionId === snapshot.session.focusSessionId)) return current;
        covered = this.hasMatchingTerminalSettlement(userId, snapshot, localFocusCloseJournal, confirmedBaseline);
        if (!covered || !this.matchesTerminalPushMarker(userId, stored, localPendingTerminalPush)) return current;
        return {
          ...stored,
          ...(localFocusCloseJournal !== undefined ? { localFocusCloseJournal } : {}),
          ...(localQueueReceipt !== undefined ? { localQueueReceipt } : {}),
        };
      });
      return covered;
    } catch (error) {
      this.logger.warn('Terminal Dock push marker could not be cleared', error);
      return false;
    } finally {
      writer?.release();
    }
  }

  getRestoredQueueOperation(userId: string, snapshot: DockSnapshot): string | undefined {
    const receipt = this.restoredQueueReceipts.get(snapshot);
    return receipt?.ownerUserId === userId ? receipt.operationId : undefined;
  }

  async readPendingTerminalPush(userId: string): Promise<DockSnapshot | undefined> {
    await this.persistChain;
    const current = await get<DockSnapshotWithLocalMetadata>(this.localCacheKey(userId));
    if (!current) return undefined;
    const { localPendingTerminalPush, localFocusCloseJournal: _journal, localQueueReceipt: _receipt, ...snapshot } = current;
    return this.matchesTerminalPushMarker(userId, snapshot, localPendingTerminalPush) ? snapshot : undefined;
  }

  private matchesTerminalPushMarker(
    userId: string, snapshot: DockSnapshot, marker: DockSnapshotWithLocalMetadata['localPendingTerminalPush'],
  ): boolean {
    return marker?.ownerUserId === userId && isTerminalDockSnapshot(snapshot)
      && marker.sessionId === snapshot.session.focusSessionId && marker.savedAt === snapshot.savedAt;
  }

  requiresRestoredTerminalPush(userId: string, snapshot: DockSnapshot): boolean {
    return this.restoredDirtyTerminalOwners.get(snapshot) === userId;
  }

  getFocusCloseJournals(userId: string): readonly DockFocusCloseJournalEntry[] {
    return this.focusCloseJournalsByOwner.get(this.ownerScopeKey(userId)) ?? [];
  }

  hasFocusCloseJournal(userId: string, operationId: string): boolean {
    return this.getFocusCloseJournals(userId).some(entry => entry.operationId === operationId);
  }

  async readFocusCloseJournal(userId: string, operationId: string): Promise<DockFocusCloseJournalEntry | null | undefined> {
    try {
      const stored = await get<DockSnapshotWithLocalMetadata>(this.localCacheKey(userId));
      if (!stored || typeof stored !== 'object' || !stored.session) return undefined;
      const raw = stored.localFocusCloseJournal;
      if (raw === undefined) return null;
      if (!Array.isArray(raw)) return undefined;
      if (!raw.some(entry => focusCloseOperationId(entry) === operationId)) return null;
      return validFocusCloseJournalEntries(raw, userId).find(entry => entry.operationId === operationId);
    } catch {
      return undefined;
    }
  }

  async readFocusCloseSettlement(userId: string, operationId: string): Promise<DockFocusCloseJournalEntry | undefined> {
    const stored = await get<DockSnapshotWithLocalMetadata>(this.localCacheKey(userId));
    return readFocusCloseSettlementEntries(stored?.localFocusCloseJournal, userId)
      .find(entry => entry.operationId === operationId);
  }

  private hasMatchingTerminalSettlement(
    userId: string, snapshot: DockSnapshot, journal: unknown, confirmedBaseline?: DockSnapshot,
  ): boolean {
    const sessionId = snapshot.session.focusSessionId;
    if (!sessionId || !isTerminalDockSnapshot(snapshot)) return false;
    // A historical match must not suppress a reversion after a later accepted edit.
    const latest = latestTerminalSnapshotEvidence(journal, userId, sessionId);
    const confirmedAt = confirmedBaseline ? Date.parse(confirmedBaseline.savedAt) : NaN;
    const baseline = confirmedBaseline && isTerminalDockSnapshot(confirmedBaseline)
      && confirmedBaseline.session.focusSessionId === sessionId && Number.isFinite(confirmedAt)
      && (!latest || confirmedAt > Date.parse(latest.savedAt))
      ? terminalDockFingerprint(confirmedBaseline) : latest?.fingerprint;
    return baseline !== undefined && baseline === terminalDockFingerprint(snapshot);
  }

  /** Durably retain a terminal Focus close intent alongside the owner snapshot. */
  async recordFocusCloseJournal(
    userId: string,
    entry: DockFocusCloseJournalEntry,
  ): Promise<boolean> {
    if (!isValidFocusCloseJournalEntry(entry, userId)) return false;
    let writer: LocalBackupUiRestoreWriterHandle | null = null;
    try {
      writer = this.beginStandaloneWriter(userId);
      let merged: DockFocusCloseJournalEntry[] = [];
      let applied = false;
      await update<DockSnapshotWithLocalMetadata | undefined>(this.localCacheKey(userId), current => {
        if (!current) return current;
        const { localFocusCloseJournal, ...stored } = current;
        const raw = mergeFocusCloseJournalEntries(localFocusCloseJournal, entry, userId);
        if (!raw) return current;
        merged = validFocusCloseJournalEntries(raw, userId);
        applied = true;
        return { ...stored, localFocusCloseJournal: raw };
      });
      if (!applied) return false;
      this.focusCloseJournalsByOwner.set(this.ownerScopeKey(userId), merged);
      return true;
    } catch (error) {
      this.logger.warn('Focus close journal could not be attached to the local snapshot', error);
      return false;
    } finally {
      writer?.release();
    }
  }

  /** Reserve or reuse one operation for the exact durable terminal snapshot. */
  async reserveTerminalPushJournal(
    userId: string, candidate: DockFocusCloseJournalEntry, confirmedBaseline?: DockSnapshot,
  ): Promise<DockFocusCloseJournalEntry | undefined> {
    if (!isValidFocusCloseJournalEntry(candidate, userId)) return undefined;
    let writer: LocalBackupUiRestoreWriterHandle | null = null;
    try {
      writer = this.beginStandaloneWriter(userId);
      let reserved: DockFocusCloseJournalEntry | undefined;
      let journals: DockFocusCloseJournalEntry[] = [];
      await update<DockSnapshotWithLocalMetadata | undefined>(this.localCacheKey(userId), current => {
        if (!current) return current;
        const { localFocusCloseJournal, localPendingTerminalPush: _marker, localQueueReceipt, ...snapshot } = current;
        if (!samePersistedFocusValue(snapshot, candidate.record.snapshot) || localQueueReceipt
          || this.hasMatchingTerminalSettlement(userId, snapshot, localFocusCloseJournal, confirmedBaseline)) return current;
        const usable = validFocusCloseJournalEntries(localFocusCloseJournal, userId);
        reserved = usable.find(entry => entry.sessionId === candidate.sessionId
          && samePersistedFocusValue(entry.record.snapshot, candidate.record.snapshot));
        if (reserved) {
          journals = usable;
          return current;
        }
        if (usable.some(entry => entry.sessionId === candidate.sessionId)) return current;
        const next = mergeFocusCloseJournalEntries(localFocusCloseJournal, candidate, userId);
        if (!next) return current;
        reserved = candidate;
        journals = validFocusCloseJournalEntries(next, userId);
        return { ...current, localFocusCloseJournal: next };
      });
      if (reserved) this.focusCloseJournalsByOwner.set(this.ownerScopeKey(userId), journals);
      return reserved;
    } catch (error) {
      this.logger.warn('Terminal Dock journal reservation failed', error);
      return undefined;
    } finally {
      writer?.release();
    }
  }

  /** Freeze a prepared CAS payload only while the stored journal still matches its captured predecessor. */
  async compareAndSwapFocusCloseJournal(
    userId: string,
    expected: DockFocusCloseJournalEntry,
    prepared: DockFocusCloseJournalEntry,
  ): Promise<boolean> {
    if (!isValidFocusCloseJournalEntry(expected, userId)
      || !isValidFocusCloseJournalEntry(prepared, userId)
      || expected.ownerUserId !== prepared.ownerUserId
      || expected.sessionId !== prepared.sessionId
      || expected.operationId !== prepared.operationId) return false;
    let writer: LocalBackupUiRestoreWriterHandle | null = null;
    try {
      writer = this.beginStandaloneWriter(userId);
      const expectedEncoding = canonicalizePersistedValue(expected);
      const preparedEncoding = canonicalizePersistedValue(prepared);
      let next: DockFocusCloseJournalEntry[] = [];
      let accepted = false;
      await update<DockSnapshotWithLocalMetadata | undefined>(this.localCacheKey(userId), current => {
        if (!current) return current;
        const raw = current.localFocusCloseJournal;
        if (!Array.isArray(raw)) return current;
        const existing = validFocusCloseJournalEntries(raw, userId)
          .find(entry => entry.operationId === expected.operationId);
        if (!existing) return current;
        const existingEncoding = canonicalizePersistedValue(existing);
        if (existingEncoding !== expectedEncoding && existingEncoding !== preparedEncoding) {
          return current;
        }
        const rewritten = raw.map(entry => focusCloseOperationId(entry) === expected.operationId ? prepared : entry);
        next = validFocusCloseJournalEntries(rewritten, userId);
        accepted = true;
        return { ...current, localFocusCloseJournal: rewritten };
      });
      if (!accepted) return false;
      this.focusCloseJournalsByOwner.set(this.ownerScopeKey(userId), next);
      return true;
    } catch (error) {
      this.logger.warn('Focus close journal CAS failed', {
        userId,
        sessionId: expected.sessionId,
        operationId: expected.operationId,
        error,
      });
      return false;
    } finally {
      writer?.release();
    }
  }

  async clearFocusCloseJournal(
    userId: string,
    operationId: string,
    expected?: DockFocusCloseJournalEntry,
    disposition?: FocusCloseSettlement,
  ): Promise<boolean> {
    let writer: LocalBackupUiRestoreWriterHandle | null = null;
    try {
      writer = this.beginStandaloneWriter(userId);
      let next: DockFocusCloseJournalEntry[] = [];
      let applied = false;
      await update<DockSnapshotWithLocalMetadata | undefined>(this.localCacheKey(userId), current => {
        if (!current) return current;
        const { localFocusCloseJournal, localPendingTerminalPush, localQueueReceipt, ...stored } = current;
        if (localFocusCloseJournal === undefined) {
          applied = true;
          return current;
        }
        if (!Array.isArray(localFocusCloseJournal)) return current;
        const rewritten = localFocusCloseJournal.filter(entry => focusCloseOperationId(entry) !== operationId);
        const usable = validFocusCloseJournalEntries(localFocusCloseJournal, userId);
        if (rewritten.length !== localFocusCloseJournal.length
          && !usable.some(entry => entry.operationId === operationId
            && (!expected || samePersistedFocusValue(entry, expected)))) return current;
        if (disposition && expected && rewritten.length !== localFocusCloseJournal.length) {
          rewritten.push({ kind: 'focus-close-settlement', schemaVersion: 1, disposition, original: expected });
        }
        next = usable.filter(entry => entry.operationId !== operationId);
        applied = true;
        const settlesMarker = usable.some(entry => entry.operationId === operationId) && expected
          && this.matchesTerminalPushMarker(userId, stored, localPendingTerminalPush)
          && samePersistedFocusValue(stored, expected.record.snapshot);
        return {
          ...stored,
          ...(rewritten.length > 0 ? { localFocusCloseJournal: rewritten } : {}),
          ...(localPendingTerminalPush && !settlesMarker ? { localPendingTerminalPush } : {}),
          ...(localQueueReceipt ? { localQueueReceipt } : {}),
        };
      });
      if (!applied) return false;
      this.focusCloseJournalsByOwner.set(this.ownerScopeKey(userId), next);
      return true;
    } catch (error) {
      this.logger.warn('Focus close journal could not be cleared after enqueue', error);
      return false;
    } finally {
      writer?.release();
    }
  }

  scheduleLocalPersist(
    snapshotFn: () => DockSnapshot,
    userId: string | null,
    getNonCriticalHoldDelay: () => number,
    trackTerminalPush = false,
  ): void {
    this.beginPendingWriter(userId);
    this.pendingLocalPersist = { snapshotFn, userId, trackTerminalPush };
    // M-3 fix: 持久化最大延迟上限，防止动画持续 hold 导致无限延迟
    const deadline = Date.now() + 10_000;
    const runPersist = () => {
      let holdDelay: number;
      try {
        holdDelay = getNonCriticalHoldDelay();
      } catch (error) {
        this.pendingLocalPersist = null;
        this.releasePendingWriter();
        this.logger.error('Scheduled dock snapshot hold check failed', error);
        return;
      }
      if (holdDelay > 0 && Date.now() < deadline) {
        this.localPersistTimer.schedule(runPersist, holdDelay);
        return;
      }
      this.pendingLocalPersist = null;
      const pendingWriter = this.takePendingWriter();
      let queued = false;
      try {
        // structuredClone prevents callers from mutating a snapshot queued for IDB.
        const cloned = structuredClone(snapshotFn());
        const key = this.localCacheKey(userId);
        const write = this.persistChain.then(async () => {
          await this.persistToIdb(key, cloned, userId, undefined, trackTerminalPush);
        }).catch(err => {
          this.logger.error('persistChain: IDB write failed, chain recovered', err);
        });
        this.persistChain = write.finally(() => pendingWriter?.release());
        queued = true;
      } catch (error) {
        this.logger.error('Scheduled dock snapshot persist failed before enqueue', error);
      } finally {
        if (!queued) pendingWriter?.release();
      }
    };
    this.localPersistTimer.schedule(runPersist, LOCAL_PERSIST_DEBOUNCE_MS);
  }

  /**
   * A keep-cloud choice can move savedAt backwards. Commit it to the exact receipt
   * before hydrating; otherwise a newer shadow can win again after an immediate reload.
   */
  async persistKeptRemoteFocus(
    userId: string, operationId: string, source: DockSnapshot, chosen: DockSnapshot, isCurrent: () => boolean,
  ): Promise<boolean> {
    const sessionId = source.session.focusSessionId;
    if (!sessionId || chosen.session.focusSessionId !== sessionId || !operationId || !isCurrent()) return false;
    const writer = this.beginStandaloneWriter(userId);
    const shadowKey = this.legacyLocalStorageKey(userId);
    const key = this.localCacheKey(userId);
    const write = this.persistChain.then(async () => {
      if (this.pendingLocalPersist || !isCurrent()) return false;
      const mirror = typeof localStorage === 'undefined' ? null : localStorage.getItem(shadowKey);
      const expected = { ...source, isDockExpanded: chosen.isDockExpanded };
      if (mirror !== null && !this.matchesKeptFocusMirror(mirror, expected, userId)) return false;
      const stillCurrent = () => !this.pendingLocalPersist && isCurrent()
        && (typeof localStorage === 'undefined' || localStorage.getItem(shadowKey) === mirror);
      let committed: DockSnapshotWithLocalMetadata | undefined;
      await update<DockSnapshotWithLocalMetadata | undefined>(key, current => {
        if (!current || !stillCurrent()) throw new Error('Dock snapshot unavailable');
        committed = this.keptFocusSnapshot(current, expected, chosen, userId, operationId);
        if (!committed) throw new Error('Dock snapshot changed');
        return committed;
      });
      if (!committed || !stillCurrent()) return false;
      if (mirror !== null) localStorage.setItem(shadowKey, JSON.stringify(chosen));
      const persisted = await get<DockSnapshotWithLocalMetadata>(key);
      return isCurrent() && samePersistedFocusValue(persisted, committed)
        && (typeof localStorage === 'undefined' || localStorage.getItem(shadowKey) === (mirror === null ? null : JSON.stringify(chosen)));
    }).catch(() => false);
    this.persistChain = write.then(() => undefined).finally(() => writer?.release());
    return write;
  }

  private matchesKeptFocusMirror(raw: string, expected: DockSnapshot, owner: string): boolean {
    const value = JSON.parse(raw) as DockSnapshotWithLocalMetadata;
    const { localPendingTerminalPush, ...snapshot } = value;
    if (localPendingTerminalPush && !this.matchesTerminalPushMarker(owner, expected, localPendingTerminalPush)) return false;
    return samePersistedFocusValue(snapshot, JSON.parse(JSON.stringify(expected)));
  }

  private keptFocusSnapshot(
    current: DockSnapshotWithLocalMetadata, expected: DockSnapshot, chosen: DockSnapshot, owner: string, operationId: string,
  ): DockSnapshotWithLocalMetadata | undefined {
    const { localQueueReceipt: receipt, localPendingTerminalPush, localFocusCloseJournal: journal, ...stored } = current;
    const sessionId = expected.session.focusSessionId;
    if (!sessionId || localPendingTerminalPush || receipt?.ownerUserId !== owner || receipt.sessionId !== sessionId
      || receipt.operationId !== operationId || (journal !== undefined && !Array.isArray(journal))
      || validFocusCloseJournalEntries(journal, owner).some(entry => entry.sessionId === sessionId)) return undefined;
    const signature = focusRecoveryComparisonSignature(expected);
    if (signature === null || focusRecoveryComparisonSignature(stored) !== signature) return undefined;
    if (!isTerminalDockSnapshot(chosen)) return { ...chosen, ...(journal !== undefined ? { localFocusCloseJournal: journal } : {}) };
    // This is a deliberate choice, not LWW. Preserve all settlements in their original order.
    const baseline: ConfirmedTerminalSnapshot = { kind: 'focus-terminal-cloud-baseline', schemaVersion: 1,
      ownerUserId: owner, sessionId, savedAt: chosen.savedAt, fingerprint: terminalDockFingerprint(chosen) };
    return { ...chosen, localFocusCloseJournal: [...(journal ?? []), baseline] };
  }

  /**
   * A view preference is not a new business snapshot. Patch each existing copy in
   * place instead of cancelling a scheduled write, replacing another tab's work,
   * or regenerating a terminal journal, receipt or pending marker.
   */
  persistPanelExpansion(snapshot: DockSnapshot, userId: string): Promise<boolean> {
    const writer = this.beginStandaloneWriter(userId);
    const expanded = snapshot.isDockExpanded;
    const key = this.localCacheKey(userId);
    const shadowKey = this.legacyLocalStorageKey(userId);
    const patch = (value: DockSnapshotWithLocalMetadata | undefined): DockSnapshotWithLocalMetadata => {
      if (value !== undefined && (!value || !value.session || !Array.isArray(value.entries))) {
        throw new Error('Cannot patch an invalid Dock snapshot');
      }
      return { ...(value ?? snapshot), isDockExpanded: expanded };
    };
    // Keep the synchronous recovery mirror even during an outstanding IDB write.
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(shadowKey);
        localStorage.setItem(shadowKey, JSON.stringify(patch(raw === null ? undefined : JSON.parse(raw))));
      }
    } catch {
      // A malformed or unavailable mirror must never be replaced with stale data.
    }
    const write = this.persistChain.then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await update<DockSnapshotWithLocalMetadata | undefined>(key, patch);
          return true;
        } catch {
          if (attempt === 1) return false;
        }
      }
      return false;
    });
    this.persistChain = write.then(() => undefined).finally(() => writer?.release());
    return write;
  }

  persistImmediateSnapshot(
    snapshotFn: () => DockSnapshot,
    userId: string | null,
    focusCloseJournal?: DockFocusCloseJournalEntry,
    trackTerminalPush = false,
  ): Promise<boolean> {
    const writer = this.beginStandaloneWriter(userId);
    try {
      this.pendingLocalPersist = null;
      this.localPersistTimer.cancel();
      this.releasePendingWriter();

      const cloned = structuredClone(snapshotFn());
      if (!focusCloseJournal) this.persistShadowToLocalStorage(cloned, userId, trackTerminalPush);
      const key = this.localCacheKey(userId);
      const write = this.persistChain
        .then(async () => {
          const persisted = await this.persistToIdb(key, cloned, userId, focusCloseJournal, trackTerminalPush);
          if (persisted && focusCloseJournal) this.persistShadowToLocalStorage(cloned, userId);
          return persisted;
        })
        .catch(err => {
          this.logger.error('Immediate dock snapshot persist failed, chain recovered', err);
          return false;
        });
      this.persistChain = write.then(() => undefined).finally(() => writer?.release());
      return write;
    } catch (error) {
      writer?.release();
      throw error;
    }
  }

  async restoreLocalSnapshot(
    userId: string | null,
    ctx: SnapshotNormalizeContext,
  ): Promise<DockSnapshot | null> {
    const currentIdbKey = this.localCacheKey(userId);
    const anonymousIdbKey = userId === null ? null : this.localCacheKey(null);
    const currentLegacyKey = this.legacyLocalStorageKey(userId);
    const anonymousLegacyKey = userId === null ? null : this.legacyLocalStorageKey(null);

    let journal: unknown;
    const { candidates, currentLegacySnapshot } = await this.collectRestoreCandidates({
      currentIdbKey,
      anonymousIdbKey,
      currentLegacyKey,
      anonymousLegacyKey,
      ctx,
      onJournal: value => { journal = value; },
    });

    const newest = candidates.reduce<PersistedSnapshotCandidate | null>(
      (best, candidate) => this.pickNewerPersistedSnapshot(best, candidate),
      null,
    );

    const owner = this.ownerScopeKey(userId);
    const marked = candidates.find(candidate => candidate.source === 'idb-current'
      && this.requiresRestoredTerminalPush(owner, candidate.snapshot));
    const wouldReplacePendingSession = marked && newest && newest !== marked
      && (!isTerminalDockSnapshot(newest.snapshot)
        || newest.snapshot.session.focusSessionId !== marked.snapshot.session.focusSessionId);
    const winner = wouldReplacePendingSession ? marked : newest;
    const rememberJournal = (value: unknown) => {
      this.focusCloseJournalsByOwner.set(owner, this.normalizeFocusCloseJournals(value, owner, ctx));
    };
    rememberJournal(journal);
    if (!winner) return null;
    if (wouldReplacePendingSession) return winner.snapshot;

    const writer = this.beginStandaloneWriter(userId);
    try {
      const promoted = await this.promoteRestoreWinner(currentIdbKey, winner, rememberJournal);
      if (!promoted) return winner.snapshot;
      this.reconcileLegacyRestoreShadow(
        winner,
        userId,
        currentLegacyKey,
        anonymousLegacyKey,
        currentLegacySnapshot,
      );
      await this.cleanupAnonymousIdbFallback(anonymousIdbKey);

      return winner.snapshot;
    } finally {
      writer?.release();
    }
  }

  private async collectRestoreCandidates(params: {
    currentIdbKey: string;
    anonymousIdbKey: string | null;
    currentLegacyKey: string;
    anonymousLegacyKey: string | null;
    ctx: SnapshotNormalizeContext;
    onJournal: (value: unknown) => void;
  }): Promise<{
    candidates: PersistedSnapshotCandidate[];
    currentLegacySnapshot: DockSnapshot | null;
  }> {
    const [currentIdbSnapshot, anonymousIdbSnapshot] = await Promise.all([
      this.readNormalizedIdbSnapshot(params.currentIdbKey, params.ctx, params.onJournal),
      params.anonymousIdbKey
        ? this.readNormalizedIdbSnapshot(params.anonymousIdbKey, params.ctx)
        : Promise.resolve(null),
    ]);
    const currentLegacySnapshot = this.readNormalizedLegacySnapshot(params.currentLegacyKey, params.ctx);
    const anonymousLegacySnapshot = params.anonymousLegacyKey
      ? this.readNormalizedLegacySnapshot(params.anonymousLegacyKey, params.ctx)
      : null;

    return {
      candidates: this.toRestoreCandidates(
        currentIdbSnapshot,
        anonymousIdbSnapshot,
        currentLegacySnapshot,
        anonymousLegacySnapshot,
      ),
      currentLegacySnapshot,
    };
  }

  private toRestoreCandidates(
    currentIdbSnapshot: DockSnapshot | null,
    anonymousIdbSnapshot: DockSnapshot | null,
    currentLegacySnapshot: DockSnapshot | null,
    anonymousLegacySnapshot: DockSnapshot | null,
  ): PersistedSnapshotCandidate[] {
    return [
      currentIdbSnapshot ? { snapshot: currentIdbSnapshot, source: 'idb-current' as const } : null,
      anonymousIdbSnapshot ? { snapshot: anonymousIdbSnapshot, source: 'idb-anonymous' as const } : null,
      currentLegacySnapshot ? { snapshot: currentLegacySnapshot, source: 'legacy-current' as const } : null,
      anonymousLegacySnapshot ? { snapshot: anonymousLegacySnapshot, source: 'legacy-anonymous' as const } : null,
    ].filter((candidate): candidate is PersistedSnapshotCandidate => !!candidate);
  }

  private async promoteRestoreWinner(
    currentIdbKey: string,
    winner: PersistedSnapshotCandidate,
    rememberJournal: (value: unknown) => void,
  ): Promise<boolean> {
    if (winner.source === 'idb-current') return true;
    try {
      let journal: unknown;
      await update<DockSnapshotWithLocalMetadata | undefined>(currentIdbKey, current => {
        journal = this.appendConfirmedTerminalSnapshot(
          current?.localFocusCloseJournal, this.restoredShadowBaselines.get(winner.snapshot),
        );
        const pending = current?.localPendingTerminalPush;
        const owner = pending?.ownerUserId;
        if (owner && this.localCacheKey(owner) === currentIdbKey && this.matchesTerminalPushMarker(owner, current!, pending)) {
          if (!isTerminalDockSnapshot(winner.snapshot) || winner.snapshot.session.focusSessionId !== pending.sessionId) {
            throw new Error('Pending terminal Dock snapshot must be handed off before replacement');
          }
          this.restoredDirtyTerminalOwners.set(winner.snapshot, owner);
          return { ...winner.snapshot, localFocusCloseJournal: journal,
            localPendingTerminalPush: { ...pending, savedAt: winner.snapshot.savedAt } };
        }
        const shadowOwner = this.restoredDirtyTerminalOwners.get(winner.snapshot);
        const shadowSessionId = winner.snapshot.session.focusSessionId;
        return {
          ...winner.snapshot,
          ...(journal !== undefined ? { localFocusCloseJournal: journal } : {}),
          ...(shadowOwner && shadowSessionId ? { localPendingTerminalPush: {
            ownerUserId: shadowOwner, sessionId: shadowSessionId, savedAt: winner.snapshot.savedAt,
          } } : {}),
        };
      });
      rememberJournal(journal);
      return true;
    } catch (err) {
      this.logger.warn('IDB restore failed', {
        code: ErrorCodes.DOCK_IDB_RESTORE_FAILED,
        error: err,
      });
      return false;
    }
  }

  private reconcileLegacyRestoreShadow(
    winner: PersistedSnapshotCandidate,
    userId: string | null,
    currentLegacyKey: string,
    anonymousLegacyKey: string | null,
    currentLegacySnapshot: DockSnapshot | null,
  ): void {
    if (typeof localStorage === 'undefined') return;
    if (winner.source === 'idb-anonymous' || winner.source === 'legacy-anonymous') {
      this.persistShadowToLocalStorage(winner.snapshot, userId);
    } else if (currentLegacySnapshot) {
      localStorage.removeItem(currentLegacyKey);
    }

    if (anonymousLegacyKey) {
      localStorage.removeItem(anonymousLegacyKey);
    }
  }

  private async cleanupAnonymousIdbFallback(anonymousIdbKey: string | null): Promise<void> {
    if (!anonymousIdbKey) return;
    try {
      await del(anonymousIdbKey);
    } catch (err) {
      this.logger.warn('IDB fallback cleanup failed', {
        code: ErrorCodes.DOCK_IDB_RESTORE_FAILED,
        error: err,
      });
    }
  }

  cancelPendingPersist(): void {
    const writer = this.takePendingWriter();
    try {
      if (this.pendingLocalPersist) {
        const { snapshotFn, userId, trackTerminalPush } = this.pendingLocalPersist;
        this.pendingLocalPersist = null;
        this.persistShadowToLocalStorage(snapshotFn(), userId, trackTerminalPush);
      }
    } finally {
      this.localPersistTimer.cancel();
      writer?.release();
    }
  }

  async discardPendingPersist(): Promise<void> {
    this.pendingLocalPersist = null;
    this.localPersistTimer.cancel();
    this.releasePendingWriter();

    try {
      await this.persistChain;
    } catch {
      // persistChain 内部已自行恢复，这里只负责等待当前串行写入收敛。
    }

    this.persistChain = Promise.resolve();
  }

  private beginPendingWriter(userId: string | null): void {
    if (!userId) {
      this.releasePendingWriter();
      return;
    }
    if (this.pendingWriter?.ownerUserId === userId) {
      this.pendingWriter.handle.renew();
      return;
    }
    this.releasePendingWriter();
    this.pendingWriter = {
      ownerUserId: userId,
      handle: beginLocalBackupUiRestoreWriter(userId, 'dock-snapshot'),
    };
  }

  private beginStandaloneWriter(userId: string | null): LocalBackupUiRestoreWriterHandle | null {
    return userId ? beginLocalBackupUiRestoreWriter(userId, 'dock-snapshot') : null;
  }

  private takePendingWriter(): LocalBackupUiRestoreWriterHandle | null {
    const handle = this.pendingWriter?.handle ?? null;
    this.pendingWriter = null;
    return handle;
  }

  private releasePendingWriter(): void {
    this.takePendingWriter()?.release();
  }

  private persistShadowToLocalStorage(snapshot: DockSnapshot, userId: string | null, trackTerminalPush = false): boolean {
    if (typeof localStorage === 'undefined') return false;
    try {
      const sessionId = snapshot.session.focusSessionId;
      const baseline = userId ? this.pendingCloudTerminalBaselines.get(userId) : undefined;
      const marker = trackTerminalPush && userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID
        && sessionId && isTerminalDockSnapshot(snapshot)
        ? {
          ownerUserId: userId,
          sessionId,
          savedAt: snapshot.savedAt,
          ...(baseline?.sessionId === sessionId ? { confirmedCloudBaseline: baseline } : {}),
        } : undefined;
      localStorage.setItem(this.legacyLocalStorageKey(userId),
        JSON.stringify(marker ? { ...snapshot, localPendingTerminalPush: marker } : snapshot));
      return true;
    } catch (err) {
      this.logger.warn('Legacy localStorage shadow persist failed', {
        code: ErrorCodes.DOCK_IDB_PERSIST_FAILED,
        error: err,
      });
      return false;
    }
  }

  private appendConfirmedTerminalSnapshot(journal: unknown, baseline?: ConfirmedTerminalSnapshot): unknown {
    if (!baseline || (journal !== undefined && !Array.isArray(journal))) return journal;
    const previous = latestTerminalSnapshotEvidence(journal, baseline.ownerUserId, baseline.sessionId);
    if (previous && (previous.fingerprint === baseline.fingerprint
      || Date.parse(baseline.savedAt) <= Date.parse(previous.savedAt))) return journal;
    return [...(journal ?? []), baseline];
  }

  /** IDB 写入（含 1 次重试），失败不阻塞业务流 */
  private async persistToIdb(
    key: string,
    value: DockSnapshot,
    userId: string | null,
    focusCloseJournal?: DockFocusCloseJournalEntry,
    trackTerminalPush = false,
  ): Promise<boolean> {
    // 配额预检：移动端 Safari 等环境 IDB 配额有限，静默降级避免数据丢失
    if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
      try {
        const { usage, quota } = await navigator.storage.estimate();
        if (usage != null && quota != null && quota - usage < 1024 * 1024) {
          this.logger.warn('IDB storage near quota limit, skipping persist', {
            code: ErrorCodes.DOCK_IDB_PERSIST_FAILED,
            usage,
            quota,
            key,
          });
          return false;
        }
      } catch {
        // estimate() 不可用时静默跳过检查，继续尝试写入
      }
    }
    const maxRetries = 1;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const ownerUserId = userId ?? 'anonymous';
        const cloudBaseline = userId ? this.pendingCloudTerminalBaselines.get(userId) : undefined;
        let journals: DockFocusCloseJournalEntry[] = [];
        let applied = false;
        await update<DockSnapshotWithLocalMetadata | undefined>(key, current => {
          const stored: Partial<DockSnapshotWithLocalMetadata> = current ? { ...current } : {};
          delete stored.localQueueReceipt;
          delete stored.localFocusCloseJournal;
          delete stored.localPendingTerminalPush;
          const receipt = current?.localQueueReceipt;
          const preserveQueueReceipt = Boolean(receipt
            && receipt.ownerUserId === ownerUserId
            && receipt.sessionId === value.session.focusSessionId
            && UUID_PATTERN.test(receipt.operationId)
            && canonicalizePersistedValue(stored) === canonicalizePersistedValue(value));
          const pending = current?.localPendingTerminalPush;
          const sessionId = value.session.focusSessionId;
          if (current && userId && this.matchesTerminalPushMarker(userId, current, pending)
            && (!isTerminalDockSnapshot(value) || sessionId !== pending!.sessionId)) return current;
          const markPending = userId && userId !== AUTH_CONFIG.LOCAL_MODE_USER_ID && !focusCloseJournal && !preserveQueueReceipt
            && isTerminalDockSnapshot(value) && sessionId
            && (trackTerminalPush || (pending?.ownerUserId === userId && pending.sessionId === sessionId));
          let journal = current?.localFocusCloseJournal;
          if (focusCloseJournal) {
            journal = mergeFocusCloseJournalOnSnapshotWrite(journal, focusCloseJournal, ownerUserId, current, value);
            if (journal === null) return current;
          }
          journal = this.appendConfirmedTerminalSnapshot(journal, cloudBaseline);
          journals = validFocusCloseJournalEntries(journal, ownerUserId);
          applied = true;
          return {
            ...value,
            ...(preserveQueueReceipt && receipt
              ? { localQueueReceipt: receipt }
              : {}),
            ...(journal !== undefined ? { localFocusCloseJournal: journal } : {}),
            ...(markPending ? { localPendingTerminalPush: { ownerUserId, sessionId, savedAt: value.savedAt } } : {}),
          };
        });
        if (applied) {
          this.focusCloseJournalsByOwner.set(this.ownerScopeKey(ownerUserId), journals);
          if (userId && cloudBaseline && this.pendingCloudTerminalBaselines.get(userId) === cloudBaseline) {
            this.pendingCloudTerminalBaselines.delete(userId);
          }
        }
        return applied;
      } catch (err) {
        if (attempt < maxRetries) continue;
        this.logger.warn('IDB persist failed after retry', {
          code: ErrorCodes.DOCK_IDB_PERSIST_FAILED,
          key,
          error: err,
        });
      }
    }
    return false;
  }

  localCacheKey(userId: string | null): string {
    const scope = userId || 'anonymous';
    return `${LOCAL_IDB_KEY_PREFIX}.${scope}`;
  }

  legacyLocalStorageKey(userId: string | null): string {
    const scope = userId || 'anonymous';
    return `${PARKING_CONFIG.DOCK_SNAPSHOT_STORAGE_KEY}.${scope}`;
  }

  // ─── Snapshot Comparison ───────────────────

  isSnapshotNewer(incoming: DockSnapshot, current: DockSnapshot): boolean {
    const incomingAt = Date.parse(incoming.savedAt);
    const currentAt = Date.parse(current.savedAt);
    if (Number.isNaN(incomingAt)) return false;
    if (Number.isNaN(currentAt)) return true;
    return incomingAt > currentAt;
  }

  // ─── Legacy Recovery ───────────────────────

  recoverLegacyExternalDragDefaultBackup(entries: DockEntry[]): DockEntry[] {
    let changed = false;
    const next = entries.map(entry => {
      const isExternalDragSource =
        entry.sourceSection === 'text' || entry.sourceSection === 'flow';
      const isLegacyManualCombo =
        entry.sourceKind === 'project-task'
        && entry.zoneSource === 'manual'
        && entry.lane === 'combo-select'
        && isExternalDragSource
        && (
          !entry.relationReason
          || entry.relationReason === 'manual:combo-select'
        );

      if (!isLegacyManualCombo) return entry;

      changed = true;
      const migrated: DockEntry = {
        ...entry,
        lane: 'backup',
        relationScore: PARKING_CONFIG.ZONE_MANUAL_BACKUP_SCORE,
        relationReason: 'manual:default-backup',
      };
      return migrated;
    });

    return changed ? next : entries;
  }

  // ─── Normalize Functions ───────────────────

  /**
   * 快照反序列化与版本归一化。
   * 将 v2~v7 的原始快照统一转换为当前版本（v7）格式。
   *
   * 版本迁移路径：
   *   v2 → 初始版本，包含基础 entries 和 focusMode
   *   v3 → 新增 dailySlots 数组
   *   v4 → 新增 session.focusScrimOn / firstDragIntervened
   *   v5 → 新增 session.highLoadCounter / burnoutTriggeredAt
   *   v6 → 新增 session.focusSessionId / focusSessionStartedAt；弃用 focusSessionState
   *   v7 → 当前版本；新增 dailyResetDate / suspendRecommendationLocked
   *
   * 所有版本共用同一归一化代码路径，因为：
   *   1. 每个字段都有独立的 fallback 默认值（在 normalizeEntry/normalizeSessionState 中处理）
   *   2. 老版本快照中缺失的字段会自动填充默认值
   *   3. 无需逐版本递增迁移——直接从任意旧版本映射到 v7
   *
   * 当新增 v8 时的维护步骤：
   *   1. 将 8 加入 SUPPORTED_VERSIONS
   *   2. 在 normalizeEntry/normalizeSessionState 中为新字段添加 fallback
   *   3. 更新 exportSnapshot 输出 version: 8
   *   4. 更新此文档块
   */
  normalizeSnapshot(raw: unknown, ctx: SnapshotNormalizeContext): DockSnapshot | null {
    if (!raw || typeof raw !== 'object') return null;
    const source = raw as Omit<Partial<DockSnapshot>, 'version'> & { version?: unknown };
    const version = source.version;
    const SUPPORTED_VERSIONS = new Set([2, 3, 4, 5, 6, 7]);
    if (!SUPPORTED_VERSIONS.has(version as number)) return null;

    const entries = Array.isArray(source.entries)
      ? source.entries.map(entry => this.normalizeEntry(entry, ctx)).filter((entry): entry is DockEntry => !!entry)
      : [];
    const dailySlots = Array.isArray(source.dailySlots)
      ? source.dailySlots.map(slot => this.normalizeDailySlot(slot)).filter((slot): slot is DailySlotEntry => !!slot)
      : [];
    const session = this.mergeSessionWithLegacy(source, entries, ctx);
    const focusMode = source.focusMode === undefined ? session.focusBlurOn : Boolean(source.focusMode);
    const focusSessionState = this.normalizeFocusSessionState(source.focusSessionState, session);

    return {
      version: CURRENT_DOCK_SNAPSHOT_VERSION,
      entries,
      focusMode,
      isDockExpanded: source.isDockExpanded === undefined ? false : Boolean(source.isDockExpanded),
      muteWaitTone: Boolean(source.muteWaitTone),
      session,
      firstDragDone: session.firstDragIntervened,
      dailySlots,
      suspendChainRootTaskId:
        typeof source.suspendChainRootTaskId === 'string' && source.suspendChainRootTaskId
          ? source.suspendChainRootTaskId
          : null,
      suspendRecommendationLocked: Boolean(source.suspendRecommendationLocked),
      pendingDecision: this.normalizePendingDecision(source.pendingDecision),
      lastRuleDecision: this.normalizeRuleDecision(source.lastRuleDecision),
      dailyResetDate:
        typeof source.dailyResetDate === 'string' && source.dailyResetDate
          ? source.dailyResetDate
          : ctx.todayDateKey,
      savedAt: typeof source.savedAt === 'string' && source.savedAt ? source.savedAt : new Date().toISOString(),
      focusSessionState: focusMode ? focusSessionState : null,
    };
  }

  private async readNormalizedIdbSnapshot(
    key: string,
    ctx: SnapshotNormalizeContext,
    onJournal?: (value: unknown) => void,
  ): Promise<DockSnapshot | null> {
    try {
      const raw = await get<DockSnapshotWithLocalMetadata>(key);
      onJournal?.(raw?.localFocusCloseJournal);
      const snapshot = this.normalizeSnapshot(raw, ctx);
      const pending = raw?.localPendingTerminalPush;
      if (snapshot && pending && typeof pending.ownerUserId === 'string'
        && key === this.localCacheKey(pending.ownerUserId) && this.matchesTerminalPushMarker(pending.ownerUserId, snapshot, pending)) {
        this.restoredDirtyTerminalOwners.set(snapshot, pending.ownerUserId);
      }
      const receipt = raw?.localQueueReceipt;
      if (snapshot && receipt && typeof receipt.ownerUserId === 'string'
        && key === this.localCacheKey(receipt.ownerUserId)
        && receipt.sessionId === snapshot.session.focusSessionId
        && typeof receipt.operationId === 'string'
        && UUID_PATTERN.test(receipt.operationId)) {
        this.restoredQueueReceipts.set(snapshot, receipt);
      }
      return snapshot;
    } catch (err) {
      this.logger.warn('IDB restore failed', {
        code: ErrorCodes.DOCK_IDB_RESTORE_FAILED,
        error: err,
      });
        return null; // eslint-disable-line no-restricted-syntax -- IDB 读取失败时"无快照"语义正确，null 触发调用方降级到 localStorage
    }
  }

  private readNormalizedLegacySnapshot(key: string, ctx: SnapshotNormalizeContext): DockSnapshot | null {
    if (typeof localStorage === 'undefined') return null;
    try {
      const legacyRaw = localStorage.getItem(key);
      if (!legacyRaw) return null;
      const parsed = JSON.parse(legacyRaw) as DockSnapshotWithLocalMetadata | null;
      const snapshot = this.normalizeSnapshot(parsed, ctx);
      const marker = parsed?.localPendingTerminalPush;
      if (snapshot && marker && typeof marker.ownerUserId === 'string'
        && key === this.legacyLocalStorageKey(marker.ownerUserId)
        && this.matchesTerminalPushMarker(marker.ownerUserId, snapshot, marker)) {
        this.restoredDirtyTerminalOwners.set(snapshot, marker.ownerUserId);
        const baseline = marker.confirmedCloudBaseline;
        if (baseline?.kind === 'focus-terminal-cloud-baseline' && baseline.schemaVersion === 1
          && baseline.ownerUserId === marker.ownerUserId && baseline.sessionId === marker.sessionId
          && typeof baseline.fingerprint === 'string' && baseline.fingerprint.length > 0
          && typeof baseline.savedAt === 'string' && Number.isFinite(Date.parse(baseline.savedAt))
          && Date.parse(baseline.savedAt) <= Date.parse(marker.savedAt)) {
          this.restoredShadowBaselines.set(snapshot, baseline);
        }
      }
      return snapshot;
    } catch (err) {
      this.logger.warn('Legacy localStorage restore failed', {
        code: ErrorCodes.DOCK_IDB_RESTORE_FAILED,
        error: err,
      });
        return null; // eslint-disable-line no-restricted-syntax -- localStorage 读取/解析失败时"无快照"语义正确，null 触发调用方降级
    }
  }

  private pickNewerPersistedSnapshot(
    current: PersistedSnapshotCandidate | null,
    incoming: PersistedSnapshotCandidate | null,
  ): PersistedSnapshotCandidate | null {
    if (!current) return incoming;
    if (!incoming) return current;
    return this.isSnapshotNewer(incoming.snapshot, current.snapshot) ? incoming : current;
  }

  private ownerScopeKey(userId: string | null): string {
    return userId || 'anonymous';
  }

  private normalizeFocusCloseJournals(
    value: unknown,
    ownerUserId: string,
    ctx: SnapshotNormalizeContext,
  ): DockFocusCloseJournalEntry[] {
    const entries: DockFocusCloseJournalEntry[] = [];
    for (const candidate of validFocusCloseJournalEntries(value, ownerUserId)) {
      const rawRecord = candidate.record;
      const snapshot = this.normalizeSnapshot(rawRecord.snapshot, ctx);
      if (!snapshot || snapshot.focusMode || !snapshot.session.focusSessionId
        || snapshot.session.focusSessionId !== candidate.sessionId
        || snapshot.session.focusSessionEndedAt === undefined
        || snapshot.savedAt !== rawRecord.updatedAt
        || rawRecord.endedAt === null
        || Date.parse(rawRecord.endedAt) !== snapshot.session.focusSessionEndedAt) {
        continue;
      }
      // The normalized view validates the record. Recovery must use the frozen representation.
      entries.push(candidate);
    }
    return entries;
  }

  /** 合并 normalizedSession 与 legacyFocusSessionState（v2-v5 兼容） */
  private mergeSessionWithLegacy(
    source: Omit<Partial<DockSnapshot>, 'version'> & { version?: unknown },
    entries: DockEntry[],
    ctx: SnapshotNormalizeContext,
  ): DockSessionState {
    const legacyFirstDragDone = Boolean(source.firstDragDone);
    const fallbackFocusMode = Boolean(source.focusMode);
    const normalizedSession = this.normalizeSessionState(source.session, entries, fallbackFocusMode, legacyFirstDragDone, ctx);
    const legacyFocusState = this.normalizeFocusSessionState(source.focusSessionState, normalizedSession);
    return {
      ...normalizedSession,
      focusScrimOn: legacyFocusState?.isFocusOverlayOn ?? normalizedSession.focusScrimOn,
      firstDragIntervened:
        legacyFocusState?.hasFirstBatchSelected ??
        normalizedSession.firstDragIntervened,
      highLoadCounter: legacyFocusState?.highLoadCounter ?? normalizedSession.highLoadCounter,
      burnoutTriggeredAt: legacyFocusState?.burnoutTriggeredAt ?? normalizedSession.burnoutTriggeredAt,
      focusSessionId: normalizedSession.focusSessionId ?? legacyFocusState?.sessionId,
      focusSessionStartedAt:
        normalizedSession.focusSessionStartedAt ??
        legacyFocusState?.sessionStartedAt,
    };
  }

  private normalizeFocusSessionState(raw: unknown, session: DockSessionState): FocusSessionState | null {
    if (!raw || typeof raw !== 'object') return null;
    return fromLegacySessionState(raw as LegacyFocusSessionState | FocusSessionState, {
      sessionId: session.focusSessionId ?? crypto.randomUUID(),
      sessionStartedAt: session.focusSessionStartedAt ?? Date.now(),
      isFocusOverlayOn: session.focusScrimOn,
      highLoadCounter: session.highLoadCounter ?? { count: 0, windowStartAt: 0 },
      burnoutTriggeredAt: session.burnoutTriggeredAt ?? null,
    });
  }

  normalizeEntry(raw: unknown, ctx: SnapshotNormalizeContext): DockEntry | null {
    const normalized = normalizeDockSnapshotEntry({
      raw,
      muteWaitTone: ctx.muteWaitTone,
    });
    if (!normalized) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(normalized.taskId)) {
      this.logger.warn('normalizeEntry: taskId is not a valid UUID', { taskId: normalized.taskId });
    }
    return normalized;
  }

  normalizeDailySlot(raw: unknown): DailySlotEntry | null {
    if (!raw || typeof raw !== 'object') return null;
    const source = raw as Partial<DailySlotEntry>;
    if (!source.id || typeof source.id !== 'string') return null;
    return {
      id: source.id,
      title: typeof source.title === 'string' ? source.title : 'Untitled daily task',
      maxDailyCount: Number.isFinite(source.maxDailyCount) ? Math.max(1, Math.floor(Number(source.maxDailyCount))) : 1,
      todayCompletedCount: Number.isFinite(source.todayCompletedCount)
        ? Math.max(0, Math.floor(Number(source.todayCompletedCount)))
        : 0,
      isEnabled: source.isEnabled !== false,
      createdAt: typeof source.createdAt === 'string' ? source.createdAt : new Date().toISOString(),
    };
  }

  normalizePendingDecision(raw: unknown): DockPendingDecision | null {
    if (!raw || typeof raw !== 'object') return null;
    const source = raw as Partial<DockPendingDecision> & { candidateTaskIds?: unknown };
    if (!source.rootTaskId || typeof source.rootTaskId !== 'string') return null;

    const candidateGroups = this.normalizeCandidateGroups(source);
    if (candidateGroups.length === 0 && !(typeof source.reason === 'string' && source.reason.includes('tight-blank'))) {
      return null;
    }

    return {
      rootTaskId: source.rootTaskId,
      rootRemainingMinutes: Number.isFinite(source.rootRemainingMinutes) ? Number(source.rootRemainingMinutes) : 0,
      candidateGroups,
      reason: typeof source.reason === 'string' && source.reason ? source.reason : '候选任务时长匹配异常',
      expiresAt: typeof source.expiresAt === 'string' ? source.expiresAt : undefined,
      autoPromoteAfterMs: Number.isFinite(source.autoPromoteAfterMs)
        ? Number(source.autoPromoteAfterMs)
        : undefined,
      createdAt: typeof source.createdAt === 'string' ? source.createdAt : new Date().toISOString(),
    };
  }

  /** 候选组归一化：支持新 candidateGroups 格式和 legacy candidateTaskIds */
  private normalizeCandidateGroups(
    source: Partial<DockPendingDecision> & { candidateTaskIds?: unknown },
  ): Array<{ type: RecommendationGroupType; taskIds: string[] }> {
    const normalizedGroups = Array.isArray(source.candidateGroups)
      ? source.candidateGroups
        .map(group => {
          if (!group || typeof group !== 'object') return null;
          const typed = group as { type?: unknown; taskIds?: unknown };
          if (
            typed.type !== 'homologous-advancement' &&
            typed.type !== 'cognitive-downgrade' &&
            typed.type !== 'asynchronous-boot'
          ) {
            return null;
          }
          const taskIds = Array.isArray(typed.taskIds)
            ? typed.taskIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
            : [];
          if (taskIds.length === 0) return null;
          return { type: typed.type, taskIds };
        })
        .filter((group): group is { type: RecommendationGroupType; taskIds: string[] } => !!group)
      : [];

    if (normalizedGroups.length > 0) return normalizedGroups;

    const legacyCandidates = Array.isArray(source.candidateTaskIds)
      ? source.candidateTaskIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
    return legacyCandidates.length > 0
      ? [{ type: 'homologous-advancement' as RecommendationGroupType, taskIds: legacyCandidates }]
      : [];
  }

  private static readonly VALID_DECISION_TYPES: ReadonlySet<DockRuleDecisionType> = new Set<DockRuleDecisionType>([
    'first_suspend_recommendation',
    'completion_followup',
    'pending_decision',
    'fragment_phase',
    'idle_promote',
  ]);

  normalizeRuleDecision(raw: unknown): DockRuleDecision | null {
    if (!raw || typeof raw !== 'object') return null;
    const source = raw as Partial<DockRuleDecision>;
    if (!source.type || typeof source.type !== 'string') return null;
    if (!DockSnapshotPersistenceService.VALID_DECISION_TYPES.has(source.type as DockRuleDecisionType)) return null;
    const reason =
      typeof source.reason === 'string' && source.reason
        ? source.reason
        : '规则引擎已完成调度';
    const recommendedTaskIds = Array.isArray(source.recommendedTaskIds)
      ? source.recommendedTaskIds.filter((item): item is string => typeof item === 'string')
      : [];
    return {
      type: source.type as DockRuleDecisionType,
      reason,
      rootTaskId: typeof source.rootTaskId === 'string' ? source.rootTaskId : undefined,
      recommendedTaskIds,
      remainingMinutes: normalizeNullableNumber(source.remainingMinutes) ?? undefined,
      ratio: normalizeNullableNumber(source.ratio),
      createdAt: typeof source.createdAt === 'string' && source.createdAt ? source.createdAt : new Date().toISOString(),
    };
  }

  normalizeSessionState(
    raw: unknown,
    entries: DockEntry[],
    fallbackFocusMode: boolean,
    legacyFirstDragDone: boolean,
    ctx: SnapshotNormalizeContext,
  ): DockSessionState {
    const source = parseSessionSource(raw);
    const fallbacks = buildSessionFallbacks(entries);
    const idLists = resolveSessionIdLists(source, fallbacks);
    const fields = normalizeSessionFields(source, entries, ctx);

    return {
      firstDragIntervened:
        source?.firstDragIntervened ??
        source?.hasFirstBatchSelected ??
        legacyFirstDragDone,
      focusBlurOn: source?.focusBlurOn ?? fallbackFocusMode,
      focusScrimOn: source?.focusScrimOn ?? true,
      schedulerPhase: source?.schedulerPhase === 'paused' ? 'paused' : 'active',
      mainTaskId:
        typeof source?.mainTaskId === 'string' && source.mainTaskId
          ? source.mainTaskId
          : source && Object.prototype.hasOwnProperty.call(source, 'mainTaskId')
            ? null
            : fallbacks.mainTaskId,
      comboSelectIds: idLists.comboSelectIds,
      backupIds: idLists.backupIds,
      ...fields,
    };
  }
}

// ─── normalizeSessionState 拆分辅助函数 ───

type SessionSource = Partial<DockSessionState> & {
  strongZoneIds?: string[];
  weakZoneIds?: string[];
  hasFirstBatchSelected?: boolean;
} | null;

function parseSessionSource(raw: unknown): SessionSource {
  return raw && typeof raw === 'object'
    ? (raw as NonNullable<SessionSource>)
    : null;
}

function buildSessionFallbacks(entries: DockEntry[]): {
  mainTaskId: string | null;
  comboSelectIds: string[];
  backupIds: string[];
} {
  const mainTaskId =
    entries.find(e => e.status === 'focusing')?.taskId ??
    entries.find(e => e.isMain && e.status !== 'completed')?.taskId ??
    null;
  const active = entries.filter(e => e.status !== 'completed' && !e.isMain);
  return {
    mainTaskId,
    comboSelectIds: active.filter(e => e.lane === 'combo-select').map(e => e.taskId),
    backupIds: active.filter(e => e.lane === 'backup').map(e => e.taskId),
  };
}

function toIdList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function resolveSessionIdLists(
  source: SessionSource,
  fallbacks: ReturnType<typeof buildSessionFallbacks>,
): { comboSelectIds: string[]; backupIds: string[] } {
  const combo = toIdList(source?.comboSelectIds);
  const backup = toIdList(source?.backupIds);
  const legacyCombo = toIdList(source?.strongZoneIds);
  const legacyBackup = toIdList(source?.weakZoneIds);
  const resolved = combo.length > 0 ? combo : legacyCombo;
  const resolvedBackup = backup.length > 0 ? backup : legacyBackup;
  return {
    comboSelectIds: resolved.length > 0 ? resolved : fallbacks.comboSelectIds,
    backupIds: resolvedBackup.length > 0 ? resolvedBackup : fallbacks.backupIds,
  };
}

function normalizeSessionFields(
  source: SessionSource,
  entries: DockEntry[],
  ctx: SnapshotNormalizeContext,
): Pick<DockSessionState, 'highLoadCounter' | 'burnoutTriggeredAt' | 'focusSessionId' | 'focusSessionStartedAt' | 'focusSessionEndedAt' | 'focusSessionBaseUpdatedAt' | 'overflowMeta'> {
  const burnoutAt = source?.burnoutTriggeredAt;
  return {
    highLoadCounter: normalizeHighLoadCounter(source?.highLoadCounter),
    burnoutTriggeredAt: burnoutAt == null ? null : Number.isFinite(burnoutAt) ? Number(burnoutAt) : null,
    focusSessionId: typeof source?.focusSessionId === 'string' && source.focusSessionId ? source.focusSessionId : undefined,
    focusSessionStartedAt: Number.isFinite(source?.focusSessionStartedAt) ? Number(source?.focusSessionStartedAt) : undefined,
    focusSessionEndedAt: Number.isSafeInteger(source?.focusSessionEndedAt) &&
      Number(source?.focusSessionEndedAt) >= Number(source?.focusSessionStartedAt) &&
      Number(source?.focusSessionEndedAt) <= 8_640_000_000_000_000
      ? Number(source?.focusSessionEndedAt) : undefined,
    focusSessionBaseUpdatedAt: source?.focusSessionBaseUpdatedAt === null
      || typeof source?.focusSessionBaseUpdatedAt === 'string' ? source.focusSessionBaseUpdatedAt : undefined,
    overflowMeta: source?.overflowMeta && typeof source.overflowMeta === 'object'
      ? {
          comboSelectOverflow: Math.max(0, Number((source.overflowMeta as { comboSelectOverflow?: unknown }).comboSelectOverflow ?? 0) || 0),
          backupOverflow: Math.max(0, Number((source.overflowMeta as { backupOverflow?: unknown }).backupOverflow ?? 0) || 0),
        }
      : ctx.buildOverflowMeta(entries.filter(e => e.status !== 'completed')),
  };
}

export function normalizeNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return null;
  return numeric;
}

export function normalizeHighLoadCounter(value: unknown): HighLoadCounter {
  if (!value || typeof value !== 'object') {
    return { count: 0, windowStartAt: 0 };
  }
  const source = value as Partial<HighLoadCounter>;
  const count = Number.isFinite(source.count) ? Math.max(0, Math.floor(Number(source.count))) : 0;
  const windowStartAt = Number.isFinite(source.windowStartAt) ? Number(source.windowStartAt) : 0;
  return { count, windowStartAt };
}
