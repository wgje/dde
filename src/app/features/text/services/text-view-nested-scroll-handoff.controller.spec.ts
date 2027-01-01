import { describe, expect, it, vi } from 'vitest';

import { TextViewNestedScrollHandoffController } from './text-view-nested-scroll-handoff.controller';

type ScrollMetrics = { top?: number; clientHeight: number; scrollHeight: number };

function defineScrollMetrics(element: HTMLElement, metrics: ScrollMetrics): void {
  const maxTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  let top = metrics.top ?? 0;
  // 与浏览器一致：scrollTop 被夹在 [0, scrollHeight - clientHeight] 之间。
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(maxTop, value));
    },
  });
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    value: metrics.clientHeight,
  });
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    value: metrics.scrollHeight,
  });
}

function createController() {
  return new TextViewNestedScrollHandoffController({
    zone: {
      runOutsideAngular: (fn: () => void) => fn(),
    } as never,
  });
}

function stubMutationObserver(): void {
  vi.stubGlobal('MutationObserver', class {
    observe() {}
    disconnect() {}
  });
}

/** 手动推进的 rAF 队列，用来逐帧确认接力是分摊出去的，而不是一次跳到底。 */
function installFrameQueue() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, callback);
    return id;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => {
    callbacks.delete(id);
  });

  const runFrame = (time: number): void => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const callback of pending) callback(time);
  };

  return {
    pending: () => callbacks.size,
    runFrame,
    /** 跑到队列清空（或达到上限），返回实际跑了几帧。 */
    runAll: (nextTime: () => number, maxFrames = 120): number => {
      let frames = 0;
      while (callbacks.size > 0 && frames < maxFrames) {
        runFrame(nextTime());
        frames += 1;
      }
      return frames;
    },
  };
}

function installClock(start = 1_000) {
  let now = start;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  return {
    advance: (ms: number): number => {
      now += ms;
      return now;
    },
  };
}

/** 文本视图根（600/1200）> 阶段滚动区（300/900）> 阶段任务列表（120/360）。 */
function mountNestedScrollers(tops: { root?: number; stage?: number; taskList?: number } = {}) {
  const root = document.createElement('div');
  const stageScroller = document.createElement('div');
  const taskList = document.createElement('div');
  stageScroller.setAttribute('data-stage-scroll-container', '');
  taskList.setAttribute('data-stage-task-list', '1');
  stageScroller.appendChild(taskList);
  root.appendChild(stageScroller);
  document.body.appendChild(root);
  defineScrollMetrics(root, { top: tops.root, clientHeight: 600, scrollHeight: 1200 });
  defineScrollMetrics(stageScroller, { top: tops.stage, clientHeight: 300, scrollHeight: 900 });
  defineScrollMetrics(taskList, { top: tops.taskList, clientHeight: 120, scrollHeight: 360 });
  return { root, stageScroller, taskList };
}

/** 返回监听器是否拦下了默认滚动。 */
function dispatchWheel(target: HTMLElement, init: WheelEventInit): boolean {
  const event = new WheelEvent('wheel', { cancelable: true, ...init });
  // happy-dom 的 WheelEvent 继承 UIEvent，不读修饰键；浏览器里它继承 MouseEvent，会带上 ctrlKey。
  if (init.ctrlKey !== undefined && event.ctrlKey !== init.ctrlKey) {
    Object.defineProperty(event, 'ctrlKey', { configurable: true, value: init.ctrlKey });
  }
  return !target.dispatchEvent(event);
}

function scrollTo(target: HTMLElement, top: number): void {
  target.scrollTop = top;
  target.dispatchEvent(new Event('scroll'));
}

describe('TextViewNestedScrollHandoffController', () => {
  it('leaves the wheel to native scrolling while the task list can still move', () => {
    stubMutationObserver();
    const frames = installFrameQueue();
    const { root, stageScroller, taskList } = mountNestedScrollers({ taskList: 0 });
    const controller = createController();

    try {
      controller.attach(root);

      expect(dispatchWheel(taskList, { deltaY: 100 })).toBe(false);
      expect(frames.pending()).toBe(0);
      expect(stageScroller.scrollTop).toBe(0);
      expect(root.scrollTop).toBe(0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('keeps native scroll chaining for a task list that does not overflow', () => {
    stubMutationObserver();
    const frames = installFrameQueue();
    const { root, taskList } = mountNestedScrollers();
    defineScrollMetrics(taskList, { clientHeight: 360, scrollHeight: 360 });
    const controller = createController();

    try {
      controller.attach(root);

      expect(dispatchWheel(taskList, { deltaY: 100 })).toBe(false);
      expect(frames.pending()).toBe(0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('hands the wheel to the stage scroller over several frames once the task list is at its end', () => {
    stubMutationObserver();
    const clock = installClock();
    const frames = installFrameQueue();
    const { root, stageScroller, taskList } = mountNestedScrollers({ taskList: 240 });
    const controller = createController();

    try {
      controller.attach(root);

      expect(dispatchWheel(taskList, { deltaY: 100 })).toBe(true);
      // 事件本身不移动外层，增量排到下一帧再缓出。
      expect(stageScroller.scrollTop).toBe(0);

      frames.runFrame(clock.advance(16));
      const firstStep = stageScroller.scrollTop;
      expect(firstStep).toBeGreaterThan(0);
      expect(firstStep).toBeLessThan(100);

      expect(frames.runAll(() => clock.advance(16))).toBeGreaterThan(1);
      expect(stageScroller.scrollTop).toBeCloseTo(100, 0);
      expect(taskList.scrollTop).toBe(240);
      expect(root.scrollTop).toBe(0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('carries the remaining wheel delta into the text view once the stage scroller is exhausted', () => {
    stubMutationObserver();
    const clock = installClock();
    const frames = installFrameQueue();
    const { root, stageScroller, taskList } = mountNestedScrollers({ taskList: 240, stage: 560 });
    const controller = createController();

    try {
      controller.attach(root);

      expect(dispatchWheel(taskList, { deltaY: 100 })).toBe(true);
      frames.runAll(() => clock.advance(16));

      expect(stageScroller.scrollTop).toBe(600);
      expect(root.scrollTop).toBeCloseTo(60, 0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('hands an upward wheel to the stage scroller when the task list is at its top', () => {
    stubMutationObserver();
    const clock = installClock();
    const frames = installFrameQueue();
    const { root, stageScroller, taskList } = mountNestedScrollers({ taskList: 0, stage: 300 });
    const controller = createController();

    try {
      controller.attach(root);

      expect(dispatchWheel(taskList, { deltaY: -100 })).toBe(true);
      frames.runAll(() => clock.advance(16));

      expect(stageScroller.scrollTop).toBeCloseTo(200, 0);
      expect(taskList.scrollTop).toBe(0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('does not cancel the wheel when no outer container can move further', () => {
    stubMutationObserver();
    const frames = installFrameQueue();
    const { root, taskList } = mountNestedScrollers({ taskList: 240, stage: 600, root: 600 });
    const controller = createController();

    try {
      controller.attach(root);

      expect(dispatchWheel(taskList, { deltaY: 100 })).toBe(false);
      expect(frames.pending()).toBe(0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('ignores pinch-zoom and horizontal wheels even at the task list boundary', () => {
    stubMutationObserver();
    const frames = installFrameQueue();
    const { root, stageScroller, taskList } = mountNestedScrollers({ taskList: 240 });
    const controller = createController();

    try {
      controller.attach(root);

      expect(dispatchWheel(taskList, { deltaY: 100, ctrlKey: true })).toBe(false);
      expect(dispatchWheel(taskList, { deltaX: 120, deltaY: 10 })).toBe(false);
      expect(frames.pending()).toBe(0);
      expect(stageScroller.scrollTop).toBe(0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('does not start touch-style momentum while native wheel scrolling settles at the boundary', () => {
    stubMutationObserver();
    const clock = installClock();
    const frames = installFrameQueue();
    const { root, stageScroller, taskList } = mountNestedScrollers({ taskList: 160 });
    const controller = createController();

    try {
      controller.attach(root);

      // 内层还有余量：滚轮交给原生平滑滚动。
      expect(dispatchWheel(taskList, { deltaY: 100 })).toBe(false);
      // 原生动画随后把列表推到底，scroll 事件落在守卫窗口内。
      scrollTo(taskList, 200);
      clock.advance(16);
      scrollTo(taskList, 240);
      clock.advance(16);
      scrollTo(taskList, 240);

      expect(frames.pending()).toBe(0);
      expect(stageScroller.scrollTop).toBe(0);
      expect(root.scrollTop).toBe(0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('still hands a touch fling that hits the task list boundary to the stage scroller', () => {
    stubMutationObserver();
    const clock = installClock();
    const frames = installFrameQueue();
    const { root, stageScroller, taskList } = mountNestedScrollers({ taskList: 160 });
    const controller = createController();

    try {
      controller.attach(root);

      scrollTo(taskList, 200);
      clock.advance(16);
      scrollTo(taskList, 240);

      const handedOff = stageScroller.scrollTop;
      expect(handedOff).toBeGreaterThan(0);
      expect(taskList.scrollTop).toBe(240);

      for (let frame = 0; frame < 80 && frames.pending() > 0; frame += 1) {
        frames.runFrame(clock.advance(16));
      }
      expect(frames.pending()).toBe(0);
      expect(stageScroller.scrollTop).toBeGreaterThan(handedOff);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('drops a queued wheel handoff when the controller detaches', () => {
    stubMutationObserver();
    const frames = installFrameQueue();
    const { root, stageScroller, taskList } = mountNestedScrollers({ taskList: 240 });
    const controller = createController();

    try {
      controller.attach(root);
      expect(dispatchWheel(taskList, { deltaY: 100 })).toBe(true);
      expect(frames.pending()).toBe(1);

      controller.detach();

      expect(frames.pending()).toBe(0);
      expect(stageScroller.scrollTop).toBe(0);
    } finally {
      controller.detach();
      root.remove();
    }
  });

  it('continues detach cleanup when one nested task list cleanup throws', () => {
    stubMutationObserver();
    const controller = createController();
    const root = document.createElement('div');
    const firstTaskList = document.createElement('div');
    const secondTaskList = document.createElement('div');
    const secondRemoveEventListener = vi.spyOn(secondTaskList, 'removeEventListener');
    vi.spyOn(firstTaskList, 'removeEventListener').mockImplementation(() => {
      throw new Error('remove failed');
    });

    firstTaskList.setAttribute('data-stage-task-list', '1');
    secondTaskList.setAttribute('data-stage-task-list', '1');
    root.append(firstTaskList, secondTaskList);

    const internals = controller as unknown as {
      nestedTaskListCleanups: Map<HTMLElement, () => void>;
    };

    try {
      controller.attach(root);

      expect(() => controller.detach()).not.toThrow();
      expect(secondRemoveEventListener).toHaveBeenCalled();
      expect(internals.nestedTaskListCleanups.size).toBe(0);
    } finally {
      internals.nestedTaskListCleanups.clear();
      controller.detach();
    }
  });
});
