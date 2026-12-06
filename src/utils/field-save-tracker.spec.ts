import { describe, expect, it } from 'vitest';
import { FieldSaveTracker } from './field-save-tracker';

describe('FieldSaveTracker', () => {
  it('ignores superseded and reset tickets even after a same-field restart', () => {
    const tracker = new FieldSaveTracker<string>();
    const old = tracker.start('expected'); const newer = tracker.start('expected');
    expect(tracker.finish(old, true)).toBe(false);
    expect(tracker.state).toBe('saving');
    tracker.reset(); const revived = tracker.start('expected');
    expect(tracker.finish(newer, false)).toBe(false);
    expect(tracker.finish(revived, true)).toBe(true);
    expect(tracker.state).toBe('idle'); expect(tracker.finish(revived, false)).toBe(false);
  });
  it('matches independent latest-field acknowledgements across completion permutations', () => {
    const permutations = (items: number[]): number[][] => items.length === 0 ? [[]]
      : items.flatMap((item, index) => permutations(items.filter((_, i) => i !== index)).map(rest => [item,...rest]));
    for (const order of permutations([0,1,2,3])) {
      const tracker = new FieldSaveTracker<string>();
      const fields = ['expected', 'wait', 'expected', 'load'];
      const results = [true, false, true, true];
      const tickets = fields.map(field => tracker.start(field));
      const model = new Map([['expected','saving'],['wait','saving'],['load','saving']]);
      for (const index of order) {
        const current = index !== 0;
        expect(tracker.finish(tickets[index],results[index])).toBe(current);
        if (current) { if(results[index]) model.delete(fields[index]); else model.set(fields[index],'failed'); }
        expect(tracker.state).toBe([...model.values()].includes('failed') ? 'failed' : model.size ? 'saving' : 'idle');
      }
      expect(tracker.state).toBe('failed');
      tracker.finish(tracker.start('wait'),true);
      expect(tracker.state).toBe('idle');
    }
  });

  it('does not let a late failed request revive an error after a newer success', () => {
    const tracker = new FieldSaveTracker<string>(); const old = tracker.start('expected');
    const current = tracker.start('expected');
    expect(tracker.finish(current,true)).toBe(true); expect(tracker.state).toBe('idle');
    expect(tracker.finish(old,false)).toBe(false); expect(tracker.state).toBe('idle');
  });
});
