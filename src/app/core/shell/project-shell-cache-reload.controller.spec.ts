import { describe, expect, it, vi } from 'vitest';

import { ProjectShellCacheReloadController } from './project-shell-cache-reload.controller';

describe('ProjectShellCacheReloadController', () => {
  it('waits for verified recovery and ignores repeated taps while it is pending', async () => {
    let finish!: () => void;
    const recovery = new Promise<void>(resolve => { finish = resolve; });
    const reloadWithCheckpoint = vi.fn().mockReturnValue(recovery);
    const controller = new ProjectShellCacheReloadController({
      logger: { error: vi.fn() },
      reloadWithCheckpoint,
    });

    await expect(Promise.all([controller.reloadPage(), controller.reloadPage(), Promise.resolve().then(finish)])).resolves.toBeDefined();
    expect(reloadWithCheckpoint).toHaveBeenCalledTimes(1);
    await controller.reloadPage();
    expect(reloadWithCheckpoint).toHaveBeenCalledTimes(2);
  });

  it('records a failed recovery without trying a different navigation', async () => {
    const failure = new Error('checkpoint unavailable');
    const logger = { error: vi.fn() };
    const reloadWithCheckpoint = vi.fn().mockRejectedValue(failure);
    const controller = new ProjectShellCacheReloadController({ logger, reloadWithCheckpoint });

    await expect(controller.reloadPage()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith('Deferred view recovery failed', failure);
    expect(reloadWithCheckpoint).toHaveBeenCalledTimes(1);
  });
});
