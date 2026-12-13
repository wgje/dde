import { describe, expect, it } from 'vitest';
import type { DockEntry } from '../../../../models/parking-dock';
import {
  EXPIRY_BATCH_WINDOW_MS,
  expiryTone,
  planExpiryPulses,
  reconcileConstellationGroups,
} from './dock-constellation-groups';

const now = Date.parse('2026-12-13T10:00:00Z');

function entry(taskId: string): DockEntry {
  return { taskId, status: 'pending_start' } as DockEntry;
}

function waiting(taskId: string, deadlineOffsetMs: number, minutes = 10): DockEntry {
  return {
    taskId,
    status: 'suspended_waiting',
    waitMinutes: minutes,
    waitStartedAt: new Date(now + deadlineOffsetMs - minutes * 60_000).toISOString(),
  } as DockEntry;
}

function finished(taskId: string): DockEntry {
  return { taskId, status: 'wait_finished', waitMinutes: null, waitStartedAt: null } as DockEntry;
}

describe('constellation page reconciliation', () => {
  it('chunks new tasks in input order', () => {
    const entries = ['a', 'b', 'c', 'd', 'e'].map(entry);
    expect(reconcileConstellationGroups(entries, 2)).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
  });

  it('keeps survivors and fills the first hole before opening a page', () => {
    const previous = [['a', 'b'], ['c', 'd'], ['e']];
    const entries = ['a', 'c', 'd', 'e', 'f'].map(entry);
    expect(reconcileConstellationGroups(entries, 2, previous)).toEqual([
      ['a', 'f'],
      ['c', 'd'],
      ['e'],
    ]);
  });

  it('does not move existing members when a task is added', () => {
    const previous = [['a', 'b'], ['c', 'd']];
    const entries = ['a', 'b', 'c', 'd', 'e'].map(entry);
    expect(reconcileConstellationGroups(entries, 2, previous)).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e'],
    ]);
  });

  it('reflows the known order when capacity shrinks', () => {
    const previous = [['a', 'b', 'c', 'd'], ['e', 'f']];
    const entries = ['a', 'b', 'c', 'd', 'e', 'f'].map(entry);
    expect(reconcileConstellationGroups(entries, 2, previous)).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e', 'f'],
    ]);
  });

  it('keeps pages and fills holes when capacity grows', () => {
    const previous = [['a', 'b'], ['c', 'd']];
    const entries = ['a', 'b', 'c', 'd', 'e'].map(entry);
    expect(reconcileConstellationGroups(entries, 3, previous)).toEqual([
      ['a', 'b', 'e'],
      ['c', 'd'],
    ]);
  });

  it('drops removed and duplicate ids while keeping survivors in place', () => {
    const previous = [['a', 'gone'], ['a', 'b'], ['c']];
    const entries = ['a', 'b', 'c', 'd'].map(entry);
    expect(reconcileConstellationGroups(entries, 2, previous)).toEqual([
      ['a', 'd'],
      ['b'],
      ['c'],
    ]);
  });

  it('guards non-positive and fractional capacities', () => {
    const entries = ['a', 'b', 'c'].map(entry);
    expect(reconcileConstellationGroups(entries, 0)).toEqual([['a'], ['b'], ['c']]);
    expect(reconcileConstellationGroups(entries, 1.9)).toEqual([['a'], ['b'], ['c']]);
    expect(reconcileConstellationGroups(entries, Number.NaN)).toEqual([['a'], ['b'], ['c']]);
  });

  it('never loses or duplicates a task', () => {
    const entries = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(entry);
    const previous = [['a', 'b', 'c'], ['d', 'e'], ['f']];
    const groups = reconcileConstellationGroups(entries, 2, previous);
    expect(groups.flat()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(new Set(groups.flat()).size).toBe(entries.length);
    expect(groups.every(group => group.length > 0 && group.length <= 2)).toBe(true);
  });
});

describe('expiry pulses', () => {
  it('returns only ready, unnotified waits', () => {
    const entries = [waiting('ready', -1_000), waiting('later', 10_000), waiting('notified', -1_000)];
    const pulses = planExpiryPulses(entries, now, new Set(['notified']));
    expect(pulses.map(pulse => pulse.taskId)).toEqual(['ready']);
  });

  it('groups deadlines within five seconds and never chains', () => {
    const entries = [waiting('a', 0), waiting('b', 4_000), waiting('c', 8_000)];
    const pulses = planExpiryPulses(entries, now + 8_000);
    expect(pulses.map(pulse => [pulse.taskId, pulse.batchIndex])).toEqual([
      ['a', 0],
      ['b', 0],
      ['c', 1],
    ]);
    expect(EXPIRY_BATCH_WINDOW_MS).toBe(5_000);
  });

  it('keeps exactly simultaneous waits in one pulse batch', () => {
    const entries = [waiting('b', 0), waiting('a', 0)];
    const pulses = planExpiryPulses(entries, now);
    expect(pulses.map(pulse => pulse.taskId)).toEqual(['a', 'b']);
    expect(pulses.every(pulse => pulse.batchIndex === 0)).toBe(true);
  });

  it('keeps a later batch tone stable as earlier batches are notified', () => {
    const entries = [waiting('a', 0), waiting('b', 2_000), waiting('c', 8_000)];
    const notified = new Set<string>();
    expect(planExpiryPulses(entries, now, notified).map(pulse => [pulse.taskId, pulse.batchIndex, pulse.tone]))
      .toEqual([['a', 0, 'gold']]);
    notified.add('a');
    expect(planExpiryPulses(entries, now + 2_000, notified).map(pulse => [pulse.taskId, pulse.batchIndex, pulse.tone]))
      .toEqual([['b', 0, 'gold']]);
    notified.add('b');
    expect(planExpiryPulses(entries, now + 8_000, notified).map(pulse => [pulse.taskId, pulse.batchIndex, pulse.tone]))
      .toEqual([['c', 1, 'clay']]);
  });

  it('reserves a later batch index for a future wait without leaking it early', () => {
    const entries = [waiting('a', 0), waiting('future', 8_000)];
    const notified = new Set<string>();
    expect(planExpiryPulses(entries, now, notified).map(pulse => pulse.taskId)).toEqual(['a']);
    notified.add('a');
    expect(planExpiryPulses(entries, now + 8_000, notified).map(pulse => [pulse.taskId, pulse.batchIndex, pulse.tone]))
      .toEqual([['future', 1, 'clay']]);
  });

  it('lets a near-future wait share the current batch without pulsing early', () => {
    const entries = [waiting('a', 0), waiting('soon', 2_000)];
    expect(planExpiryPulses(entries, now).map(pulse => pulse.taskId)).toEqual(['a']);
    expect(planExpiryPulses(entries, now + 2_000).map(pulse => [pulse.taskId, pulse.batchIndex]))
      .toEqual([['a', 0], ['soon', 0]]);
  });

  it('pulses a finished wait immediately and never treats unknown time as ready', () => {
    const invalid = { ...waiting('invalid', 0), waitStartedAt: 'bad' } as DockEntry;
    const pulses = planExpiryPulses([finished('done'), invalid], now);
    expect(pulses.map(pulse => pulse.taskId)).toEqual(['done']);
    expect(pulses[0].deadline).toBe(0);
  });

  it('keeps a finished wait on its original deadline and batch', () => {
    const started = new Date(now + 8_000 - 10 * 60_000).toISOString();
    const suspended = { taskId: 'a', status: 'suspended_waiting', waitMinutes: 10, waitStartedAt: started } as DockEntry;
    const finished = { ...suspended, status: 'wait_finished' } as DockEntry;
    const other = waiting('b', 2_000);
    const before = planExpiryPulses([suspended, other], now + 8_000);
    const after = planExpiryPulses([finished, other], now + 8_000);
    expect(after).toEqual(before);
    expect(after.find(pulse => pulse.taskId === 'a')).toMatchObject({
      deadline: now + 8_000,
      batchIndex: 1,
      tone: 'clay',
    });
  });

  it('softens later batches and survives a non-finite clock', () => {
    expect(expiryTone(0)).toBe('gold');
    expect(expiryTone(1)).toBe('clay');
    expect(expiryTone(2)).toBe('sage');
    expect(expiryTone(99)).toBe('sage');
    expect(planExpiryPulses([waiting('a', 0)], Number.NaN)).toEqual([]);
  });
});
