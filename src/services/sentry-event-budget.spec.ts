import { describe, expect, it } from 'vitest';
import { SentryEventBudget } from './sentry-event-budget';

describe('SentryEventBudget', () => {
  it('keeps the first example of distinct failures while folding a repeat storm', () => {
    const budget = new SentryEventBudget();
    expect(budget.admit('storage', 1000)).toEqual({ allowed: true, suppressed: 0 });
    for (let i = 0; i < 100; i++) expect(budget.admit('storage', 1001 + i).allowed).toBe(false);
    expect(budget.admit('auth', 1200).allowed).toBe(true);
    expect(budget.admit('storage', 61_000)).toEqual({ allowed: true, suppressed: 100 });
  });

  it('bounds both cardinality and transmission rate without unbounded memory', () => {
    const budget = new SentryEventBudget(2, 3);
    expect(budget.admit('a', 1000).allowed).toBe(true);
    expect(budget.admit('b', 1001).allowed).toBe(true);
    expect(budget.admit('c', 1002).allowed).toBe(false);
    for (let i = 0; i < 100; i++) budget.admit(String(i), 1003 + i);
    expect(budget.snapshot()).toMatchObject({ trackedKeys: 3, rateLimited: 101 });
    expect(budget.admit('c', 61_001).allowed).toBe(true);
  });

  it('recovers from a wall-clock rollback instead of silencing a failure indefinitely', () => {
    const budget = new SentryEventBudget();
    budget.admit('a', 100_000);
    expect(budget.admit('a', 1000).allowed).toBe(true);
  });
});
