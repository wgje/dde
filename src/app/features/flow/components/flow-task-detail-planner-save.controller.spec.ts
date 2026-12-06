import { describe, expect, it, vi } from 'vitest';

import { FlowTaskDetailPlannerSaveController } from './flow-task-detail-planner-save.controller';

function createHarness() {
  let activeTaskId: string | null = 'task-a';
  let detailOpen = true;
  const markForCheck = vi.fn();
  const controller = new FlowTaskDetailPlannerSaveController({
    isScopeActive: taskId => detailOpen && activeTaskId === taskId,
    markForCheck,
  });
  controller.setScope('task-a');

  return {
    controller,
    markForCheck,
    setActiveTaskId: (value: string | null) => {
      activeTaskId = value;
    },
    setDetailOpen: (value: boolean) => {
      detailOpen = value;
    },
  };
}

describe('FlowTaskDetailPlannerSaveController', () => {
  it('publishes saving then idle for the active task', async () => {
    let resolveSave!: (saved: boolean) => void;
    const { controller, markForCheck } = createHarness();

    const saving = controller.persist('task-a', () => new Promise(resolve => {
      resolveSave = resolve;
    }));
    expect(controller.state()).toBe('saving');

    resolveSave(true);
    await expect(saving).resolves.toBe(true);

    expect(controller.state()).toBe('idle');
    expect(markForCheck).toHaveBeenCalledTimes(1);
  });

  it('converts rejected saves into a failed result and state', async () => {
    const { controller } = createHarness();

    await expect(controller.persist('task-a', async () => {
      throw new Error('save failed');
    })).resolves.toBe(false);

    expect(controller.state()).toBe('failed');
  });

  it('keeps the newest request state when an older save finishes late', async () => {
    let resolveFirst!: (saved: boolean) => void;
    let resolveSecond!: (saved: boolean) => void;
    const { controller } = createHarness();
    const first = controller.persist('task-a', () => new Promise(resolve => {
      resolveFirst = resolve;
    }));
    const second = controller.persist('task-a', () => new Promise(resolve => {
      resolveSecond = resolve;
    }));

    resolveSecond(false);
    await second;
    expect(controller.state()).toBe('failed');

    resolveFirst(true);
    await first;
    expect(controller.state()).toBe('failed');
  });

  it('invalidates an in-flight save when the detail scope changes', async () => {
    let resolveSave!: (saved: boolean) => void;
    const { controller, setActiveTaskId } = createHarness();
    const saving = controller.persist('task-a', () => new Promise(resolve => {
      resolveSave = resolve;
    }));

    setActiveTaskId('task-b');
    controller.setScope('task-b');
    expect(controller.state()).toBe('idle');

    resolveSave(false);
    await saving;
    expect(controller.state()).toBe('idle');
  });

  it('does not expose saving state for an inactive task', async () => {
    const { controller, setDetailOpen } = createHarness();
    setDetailOpen(false);

    await expect(controller.persist('task-a', async () => true)).resolves.toBe(true);

    expect(controller.state()).toBe('idle');
  });

  it('invalidates state when destroyed', () => {
    const { controller } = createHarness();
    controller.destroy();

    expect(controller.state()).toBe('idle');
  });

  it('does not hide a failed field behind another successful field', async () => {
    let finishExpected!: (saved: boolean) => void;
    let finishWait!: (saved: boolean) => void;
    const { controller } = createHarness();
    const persist = controller.persist.bind(controller);
    const expected = persist('task-a', () => new Promise(resolve => { finishExpected = resolve; }), 'expectedMinutes');
    const waiting = persist('task-a', () => new Promise(resolve => { finishWait = resolve; }), 'waitMinutes');
    finishExpected(false); await expected;
    expect(controller.state()).toBe('failed');
    finishWait(true); await waiting;
    expect(controller.state()).toBe('failed');
    await persist('task-a', async () => true, 'waitMinutes');
    expect(controller.state()).toBe('failed');
    await persist('task-a', async () => true, 'expectedMinutes');
    expect(controller.state()).toBe('idle');
  });
  it('does not report idle while another field is still saving', async () => {
    let finishExpected!: (saved: boolean) => void;
    const { controller } = createHarness();
    const persist = controller.persist.bind(controller);
    const expected = persist('task-a', () => new Promise(resolve => { finishExpected = resolve; }), 'expectedMinutes');
    await persist('task-a', async () => true, 'waitMinutes');
    expect(controller.state()).toBe('saving');
    finishExpected(true); await expected;
    expect(controller.state()).toBe('idle');
  });

  it('rejects a pre-close same-task completion after reopening', async () => {
    const {controller} = createHarness();
    let finishOld!: (saved: boolean) => void; let finishFresh!: (saved: boolean) => void;
    const old = controller.persist('task-a',()=>new Promise(resolve=>{finishOld=resolve;}),'expectedMinutes');
    controller.setScope(null); controller.setScope('task-a');
    const fresh = controller.persist('task-a',()=>new Promise(resolve=>{finishFresh=resolve;}),'expectedMinutes');
    finishOld(false); await old; expect(controller.state()).toBe('saving');
    finishFresh(true); await fresh; expect(controller.state()).toBe('idle');
  });
});
