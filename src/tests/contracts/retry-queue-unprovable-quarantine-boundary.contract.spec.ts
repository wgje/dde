import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '../../..');
const runnerPath = path.join(repoRoot, 'src/app/core/services/sync/retry-queue-runner.service.ts');
const controllerPath = path.join(
  repoRoot,
  'src/app/core/services/sync/retry-queue-unprovable-quarantine.controller.ts',
);

function sourceLines(filePath: string): number {
  return fs.readFileSync(filePath, 'utf8').split(/\r\n|\r|\n/).length;
}

describe('retry queue unprovable quarantine boundary', () => {
  it('keeps the runner source inside the 800-line boundary', () => {
    // Same counting rule as scripts/code-health-baseline.cjs (split on any newline).
    expect(sourceLines(runnerPath)).toBeLessThanOrEqual(800);
  });

  it('delegates the quarantine exit to the focused controller', () => {
    const runner = fs.readFileSync(runnerPath, 'utf8');
    expect(runner).toContain("from './retry-queue-unprovable-quarantine.controller'");
    expect(runner).toContain('this.unprovableQuarantine.quarantine(');
    expect(runner).toContain('this.unprovableQuarantine.shouldQuarantine(');
    expect(runner).not.toContain('removeItemsFromAllViews(new Set([item.id]))');
  });

  it('binds every archive/removal to the owner session, operation id and row preimage', () => {
    const controller = fs.readFileSync(controllerPath, 'utf8');
    expect(controller).toContain('isOwnerSessionCurrent(session)');
    expect(controller).toContain('row.operationId === item.operationId');
    expect(controller).toContain('resolveItemOwnerUserId(row) === session.ownerUserId');
    expect(controller).toContain('isRowStillCurrent(session, entry)');
    expect(controller).toContain('removeRetryQueueRowsByReference');
    expect(controller).toContain('persistNow(removedIds)');
    expect(controller).toContain('restoreQueueViews(visibleBefore, hiddenBefore)');
  });
});