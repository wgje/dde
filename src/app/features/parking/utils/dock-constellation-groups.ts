import type { DockEntry } from '../../../../models/parking-dock';
import { waitingDeadlineMs } from './dock-constellation-layout';

/** Expiries within this window are treated as one visual batch. */
export const EXPIRY_BATCH_WINDOW_MS = 5_000;

export type ExpiryTone = 'gold' | 'clay' | 'sage';

export interface ExpiryPulse {
  taskId: string;
  deadline: number;
  batchIndex: number;
  tone: ExpiryTone;
}

interface PreviousPages {
  flattened: string[];
  keptPages: string[][];
  shrunk: boolean;
}

function collectPreviousPages(
  previous: readonly (readonly string[])[],
  current: ReadonlySet<string>,
  capacity: number,
): PreviousPages {
  const known = new Set<string>();
  const flattened: string[] = [];
  const keptPages: string[][] = [];
  let shrunk = false;
  for (const page of previous) {
    const kept: string[] = [];
    for (const taskId of page) {
      if (!current.has(taskId) || known.has(taskId)) continue;
      known.add(taskId);
      kept.push(taskId);
      flattened.push(taskId);
    }
    if (kept.length > capacity) shrunk = true;
    if (kept.length) keptPages.push(kept);
  }
  return { flattened, keptPages, shrunk };
}

function chunk(values: readonly string[], capacity: number): string[][] {
  const pages: string[][] = [];
  for (let index = 0; index < values.length; index += capacity) {
    pages.push(values.slice(index, index + capacity));
  }
  return pages;
}

function unplacedCursor(entries: readonly DockEntry[], placed: Set<string>): () => string | null {
  let cursor = 0;
  return () => {
    while (cursor < entries.length) {
      const taskId = entries[cursor++].taskId;
      if (placed.has(taskId)) continue;
      placed.add(taskId);
      return taskId;
    }
    return null;
  };
}

function fillHoles(groups: string[][], capacity: number, next: () => string | null): void {
  for (const group of groups) {
    while (group.length < capacity) {
      const taskId = next();
      if (!taskId) return;
      group.push(taskId);
    }
  }
}

function appendPages(groups: string[][], capacity: number, next: () => string | null): void {
  let tail: string[] = [];
  let taskId: string | null;
  while ((taskId = next())) {
    tail.push(taskId);
    if (tail.length === capacity) {
      groups.push(tail);
      tail = [];
    }
  }
  if (tail.length) groups.push(tail);
}

/**
 * Reconcile stable constellation pages for one side of the dock.
 *
 * Same-capacity changes never move survivors between pages: new tasks fill the
 * first hole, then start a new page. A capacity shrink reflows the known order
 * deterministically in chunks so nothing is lost. Empty pages are dropped so
 * navigation never lands on a blank page.
 */
export function reconcileConstellationGroups(
  entries: readonly DockEntry[],
  capacity: number,
  previous: readonly (readonly string[])[] = [],
): string[][] {
  const safeCapacity = Math.max(1, Math.floor(capacity) || 1);
  const current = new Set(entries.map(entry => entry.taskId));
  const { flattened, keptPages, shrunk } = collectPreviousPages(previous, current, safeCapacity);
  const groups = shrunk ? chunk(flattened, safeCapacity) : [...keptPages];
  const placed = new Set(flattened);
  const next = unplacedCursor(entries, placed);
  fillHoles(groups, safeCapacity, next);
  appendPages(groups, safeCapacity, next);
  return groups;
}

export function expiryTone(batchIndex: number): ExpiryTone {
  if (batchIndex <= 0) return 'gold';
  if (batchIndex === 1) return 'clay';
  return 'sage';
}

/**
 * Plan the short light pulses for waits that have reached their deadline.
 * A batch is anchored on its earliest deadline, so nearby deadlines never chain
 * into an unbounded group. Batching runs over every valid wait, including
 * future and already-notified ones, so a later batch keeps its tone when an
 * earlier batch is dismissed. Each task still pulses only when it is ready.
 */
export function planExpiryPulses(
  entries: readonly DockEntry[],
  now: number,
  notified: ReadonlySet<string> = new Set(),
): ExpiryPulse[] {
  if (!Number.isFinite(now)) return [];
  const seen = new Set<string>();
  const all: Array<{ taskId: string; deadline: number; ready: boolean }> = [];
  for (const entry of entries) {
    if (seen.has(entry.taskId)) continue;
    if (entry.status !== 'suspended_waiting' && entry.status !== 'wait_finished') continue;
    const deadline = waitingDeadlineMs(entry);
    if (deadline === null) continue;
    seen.add(entry.taskId);
    all.push({
      taskId: entry.taskId,
      deadline,
      ready: entry.status === 'wait_finished' || deadline <= now,
    });
  }
  all.sort((a, b) => a.deadline - b.deadline || a.taskId.localeCompare(b.taskId));

  const pulses: ExpiryPulse[] = [];
  let anchor: number | null = null;
  let batchIndex = 0;
  for (const item of all) {
    if (anchor === null || item.deadline > anchor + EXPIRY_BATCH_WINDOW_MS) {
      anchor = item.deadline;
      batchIndex += 1;
    }
    const stableBatch = batchIndex - 1;
    if (!item.ready || notified.has(item.taskId)) continue;
    pulses.push({
      taskId: item.taskId,
      deadline: item.deadline,
      batchIndex: stableBatch,
      tone: expiryTone(stableBatch),
    });
  }
  return pulses;
}
