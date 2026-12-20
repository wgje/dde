import { Injector, signal } from '@angular/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FocusStartupProbeService } from './focus-startup-probe.service';
import { AuthService } from './auth.service';
import { BootStageService } from './boot-stage.service';
import { BlackBoxSyncService } from './black-box-sync.service';
import { GateService } from './gate.service';
import { LoggerService } from './logger.service';
import { StartupGateHandoffReadinessService } from './startup-gate-handoff-readiness.service';
import { gateState, resetFocusState } from '../state/focus-stores';
import { FEATURE_FLAGS } from '../config/feature-flags.config';

describe('FocusStartupProbeService', () => {
  const flushPromises = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };

  beforeEach(() => {
    resetFocusState();
  });

  it('keeps a presented Text workspace stable when background startup pull discovers a Gate', async () => {
    let finishPull = (): void => undefined;
    const pullChanges = vi.fn().mockResolvedValue(undefined)
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishPull = resolve; }));
    const checkGate = vi.fn()
      .mockImplementationOnce(() => gateState.set('bypassed'))
      .mockImplementation(() => gateState.set('reviewing'));
    const handedOff = signal(false);
    const injector = Injector.create({ providers: [
      { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
      { provide: AuthService, useValue: { currentUserId: signal('user-1') } },
      { provide: BootStageService, useValue: { isWorkspaceHandoffReady: handedOff } },
      { provide: BlackBoxSyncService, useValue: {
        loadFromLocal: vi.fn().mockResolvedValue([]), pullChanges,
      } },
      { provide: GateService, useValue: { checkGate, state: gateState } },
      { provide: LoggerService, useValue: { category: () => ({
        debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn(),
      }) } },
    ] });
    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();
    expect(checkGate).toHaveBeenCalledTimes(1);
    handedOff.set(true);
    finishPull();
    await flushPromises();
    expect(pullChanges).toHaveBeenCalledTimes(1);
    expect(checkGate).toHaveBeenCalledTimes(1);
    expect(gateState()).toBe('bypassed');
    expect(service.isProbeDone()).toBe(true);
    await service.recheckGate({ source: 'manual', reloadLocal: false });
    expect(checkGate).toHaveBeenCalledTimes(2);
    expect(gateState()).toBe('reviewing');
  });

  it('应立即执行本地检查并更新待处理状态', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();

    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(loadFromLocal).toHaveBeenCalledWith({
      expectedUserId: 'user-1',
      requireCurrentUser: true,
    });
    expect(pullChanges).toHaveBeenCalledWith({
      reason: 'gate-review',
      force: true,
      expectedUserId: 'user-1',
    });
    expect(checkGate).toHaveBeenCalledTimes(2);
    expect(service.isProbeDone()).toBe(true);
    expect(service.hasPendingGateWork()).toBe(true);
  });

  it('同一 owner 的身份 fence 确认后应重启本地判定，而非被用户缓存短路', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const checkGate = vi.fn();
    const userIdSignal = signal<string | null>('user-1');
    let authIdentityFence = 'generation-1';
    const readiness = {
      beginLocalDecision: vi.fn(() => 11),
      markLocalDecision: vi.fn(),
      markLocalDecisionFailed: vi.fn(),
    };
    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        {
          provide: AuthService,
          useValue: {
            currentUserId: userIdSignal,
            captureAuthIdentityFence: () => authIdentityFence,
          },
        },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        { provide: StartupGateHandoffReadinessService, useValue: readiness },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();
    service.initialize();
    await flushPromises();
    expect(readiness.beginLocalDecision).toHaveBeenCalledTimes(1);

    authIdentityFence = 'generation-2';
    service.initialize();
    await flushPromises();

    expect(readiness.beginLocalDecision).toHaveBeenCalledTimes(2);
    expect(readiness.beginLocalDecision).toHaveBeenLastCalledWith(
      'user-1',
      'user-1:generation-2',
    );
    expect(loadFromLocal).toHaveBeenCalledTimes(2);
  });

  it('禁用 Focus 启动探针时明确上报 clear，避免 handoff 等待未知状态', async () => {
    const original = FEATURE_FLAGS.FOCUS_STARTUP_THROTTLED_CHECK_V1;
    (FEATURE_FLAGS as { FOCUS_STARTUP_THROTTLED_CHECK_V1: boolean }).FOCUS_STARTUP_THROTTLED_CHECK_V1 = false;
    const loadFromLocal = vi.fn();
    const readiness = {
      beginLocalDecision: vi.fn(() => 13),
      markLocalDecision: vi.fn(),
      markLocalDecisionFailed: vi.fn(),
    };
    try {
      const injector = Injector.create({
        providers: [
          { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
          {
            provide: AuthService,
            useValue: {
              currentUserId: signal<string | null>('user-1'),
              captureAuthIdentityFence: () => 'generation-1',
            },
          },
          { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges: vi.fn() } },
          { provide: GateService, useValue: { checkGate: vi.fn(), state: gateState } },
          { provide: StartupGateHandoffReadinessService, useValue: readiness },
          {
            provide: LoggerService,
            useValue: {
              category: () => ({
                debug: vi.fn(),
                warn: vi.fn(),
                info: vi.fn(),
                error: vi.fn(),
              }),
            },
          },
        ],
      });

      const service = injector.get(FocusStartupProbeService);
      service.initialize();
      await flushPromises();

      expect(readiness.markLocalDecision).toHaveBeenCalledWith('user-1', 13, 'clear');
      expect(loadFromLocal).not.toHaveBeenCalled();
      expect(service.isProbeDone()).toBe(true);
    } finally {
      (FEATURE_FLAGS as { FOCUS_STARTUP_THROTTLED_CHECK_V1: boolean }).FOCUS_STARTUP_THROTTLED_CHECK_V1 = original;
    }
  });

  it('项目入口应先用当前快照激活大门，再继续本地与远端复核', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.checkGateForProjectEntry();

    expect(checkGate).toHaveBeenCalledTimes(1);
    expect(service.hasPendingGateWork()).toBe(true);

    await flushPromises();

    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(pullChanges).toHaveBeenCalledWith({
      reason: 'gate-review',
      force: true,
      expectedUserId: 'user-1',
    });
    expect(checkGate).toHaveBeenCalledTimes(3);
    expect(service.isProbeDone()).toBe(true);
  });

  it('项目入口本地预热只水合快照，不直接弹出大门', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.warmProjectEntryGateSnapshot();
    await flushPromises();

    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(loadFromLocal).toHaveBeenCalledWith({
      expectedUserId: 'user-1',
      requireCurrentUser: true,
    });
    expect(pullChanges).not.toHaveBeenCalled();
    expect(checkGate).not.toHaveBeenCalled();
    expect(service.hasPendingGateWork()).toBe(false);
  });

  it('项目入口预热在 currentUserId 未确认前不应读取本地快照', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>(null);

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        {
          provide: AuthService,
          useValue: {
            currentUserId: userIdSignal,
            peekPersistedSessionIdentity: () => ({ userId: 'user-1' }),
            peekPersistedOwnerHint: () => 'user-1',
          },
        },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.warmProjectEntryGateSnapshot();
    service.checkGateForProjectEntry();
    await flushPromises();

    expect(loadFromLocal).not.toHaveBeenCalled();
    expect(pullChanges).not.toHaveBeenCalled();
    expect(checkGate).not.toHaveBeenCalled();
    expect(service.hasPendingGateWork()).toBe(false);
  });

  it('项目入口探针在远端复核进行中应避免重复强制拉取', async () => {
    let resolvePull = (): void => undefined;
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockImplementation(() => new Promise<void>((resolve) => {
      resolvePull = resolve;
    }));
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.checkGateForProjectEntry();
    await flushPromises();

    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(pullChanges).toHaveBeenCalledTimes(1);
    expect(checkGate).toHaveBeenCalledTimes(2);

    service.checkGateForProjectEntry();

    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(pullChanges).toHaveBeenCalledTimes(1);
    expect(checkGate).toHaveBeenCalledTimes(3);

    resolvePull();
    await flushPromises();

    expect(pullChanges).toHaveBeenCalledTimes(1);
    expect(checkGate).toHaveBeenCalledTimes(4);
  });

  it('本地与远端都未命中时应在 gate-review 复核后保持无待处理状态', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('bypassed'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();

    expect(pullChanges).toHaveBeenCalledWith({
      reason: 'gate-review',
      force: true,
      expectedUserId: 'user-1',
    });
    expect(checkGate).toHaveBeenCalledTimes(2);
    expect(service.hasPendingGateWork()).toBe(false);
  });

  it('小组件打开项目时应先拉取远端黑匣子再检查大门，避免旧本地快照复活已读内容', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('bypassed'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.primeWidgetWorkspaceGateSync();
    service.initialize();
    await flushPromises();

    expect(loadFromLocal).not.toHaveBeenCalled();
    expect(pullChanges).toHaveBeenCalledWith({
      reason: 'gate-review',
      force: true,
      expectedUserId: 'user-1',
    });
    expect(checkGate).toHaveBeenCalledTimes(1);
    expect(service.hasPendingGateWork()).toBe(false);
  });

  it('本地快照未命中时应强制执行 gate-review 远端复核并再次检查大门', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi
      .fn()
      .mockImplementationOnce(() => gateState.set('bypassed'))
      .mockImplementationOnce(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(true);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();

    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(pullChanges).toHaveBeenCalledWith({
      reason: 'gate-review',
      force: true,
      expectedUserId: 'user-1',
    });
    expect(checkGate).toHaveBeenCalledTimes(2);
    expect(service.hasPendingGateWork()).toBe(true);
  });

  it('相同用户重复 initialize 应保持结果信号稳定', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('bypassed'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();
    service.initialize();
    await flushPromises();

    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(pullChanges).toHaveBeenCalledTimes(1);
    expect(service.isProbeDone()).toBe(true);
    expect(service.hasPendingGateWork()).toBe(false);
  });

  it('启动探针本地加载期间用户切换时不应把过期探针标记为完成', async () => {
    let resolveLocal = (): void => undefined;
    const loadFromLocal = vi.fn().mockImplementation(() => new Promise<void>((resolve) => {
      resolveLocal = resolve;
    }));
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();

    userIdSignal.set('user-2');
    resolveLocal();
    await flushPromises();

    expect(checkGate).not.toHaveBeenCalled();
    expect(pullChanges).not.toHaveBeenCalled();
    expect(service.isProbeDone()).toBe(false);
    expect(service.hasPendingGateWork()).toBe(false);
  });

  it('过期探针结束时不应清空新用户正在运行的探针句柄', async () => {
    const localResolvers: Array<() => void> = [];
    const loadFromLocal = vi.fn().mockImplementation(() => new Promise<void>((resolve) => {
      localResolvers.push(resolve);
    }));
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);

    try {
      service.initialize();
      await flushPromises();
      expect(loadFromLocal).toHaveBeenCalledTimes(1);

      userIdSignal.set('user-2');
      service.initialize();
      await flushPromises();
      expect(loadFromLocal).toHaveBeenCalledTimes(2);

      localResolvers[0]?.();
      await flushPromises();

      service.initialize();
      await flushPromises();

      expect(loadFromLocal).toHaveBeenCalledTimes(2);
    } finally {
      for (const resolve of localResolvers) {
        resolve();
      }
      await flushPromises();
    }
  });

  it('resume-local 强制重探测时应绕过一次性初始化保护', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();

    await service.recheckGate({ source: 'resume-local' });

    expect(loadFromLocal).toHaveBeenCalledTimes(2);
    expect(pullChanges).toHaveBeenCalledTimes(2);
    expect(checkGate).toHaveBeenCalledTimes(4);
    expect(service.hasPendingGateWork()).toBe(true);
  });

  it('resume-remote 重探测应直接复核 gate 而不重复读取本地缓存', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    await service.recheckGate({ source: 'resume-remote', reloadLocal: false });

    expect(loadFromLocal).not.toHaveBeenCalled();
    expect(pullChanges).toHaveBeenCalledWith({
      reason: 'gate-review',
      force: true,
      expectedUserId: 'user-1',
    });
    expect(checkGate).toHaveBeenCalledTimes(1);
    expect(service.hasPendingGateWork()).toBe(true);
  });

  it('恢复时 auth 信号短暂为空，force recheck 仍应沿用已初始化用户完成 gate 复核', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>('user-1');

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        { provide: AuthService, useValue: { currentUserId: userIdSignal } },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();

    userIdSignal.set(null);
    await service.recheckGate({ source: 'resume-local' });

    expect(loadFromLocal).toHaveBeenCalledTimes(2);
    expect(pullChanges).toHaveBeenCalledTimes(2);
    expect(checkGate).toHaveBeenCalledTimes(4);
    expect(service.hasPendingGateWork()).toBe(true);
  });

  it('应在远端 pull 前上报本地 pending 判定，并只上报一次本地决策', async () => {
    let resolveLocal!: (value: unknown[]) => void;
    let resolvePull!: () => void;
    const loadFromLocal = vi.fn(
      () => new Promise<unknown[]>((resolve) => { resolveLocal = resolve; }),
    );
    const pullChanges = vi.fn(
      () => new Promise<void>((resolve) => { resolvePull = resolve; }),
    );
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const userIdSignal = signal<string | null>('user-1');
    const readiness = {
      beginLocalDecision: vi.fn(() => 7),
      markLocalDecision: vi.fn(),
      markLocalDecisionFailed: vi.fn(),
    };

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        {
          provide: AuthService,
          useValue: {
            currentUserId: userIdSignal,
            captureAuthIdentityFence: () => 'generation-1',
          },
        },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        { provide: StartupGateHandoffReadinessService, useValue: readiness },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    delete (window as Window & { __NANOFLOW_STARTUP_TRACE__?: unknown }).__NANOFLOW_STARTUP_TRACE__;
    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();

    expect(readiness.beginLocalDecision).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-1',
    );
    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(pullChanges).not.toHaveBeenCalled();

    resolveLocal([]);
    await flushPromises();

    expect(readiness.markLocalDecision).toHaveBeenCalledWith('user-1', 7, 'pending');
    const trace = (window as Window & {
      __NANOFLOW_STARTUP_TRACE__?: Array<{
        event: string;
        data: Record<string, unknown> | null;
      }>;
    }).__NANOFLOW_STARTUP_TRACE__;
    expect(trace).toContainEqual(expect.objectContaining({
      event: 'focus.local_probe_start',
      data: { source: 'startup' },
    }));
    expect(trace).toContainEqual(expect.objectContaining({
      event: 'focus.local_decision',
      data: { source: 'startup', decision: 'pending' },
    }));
    expect(pullChanges).toHaveBeenCalledTimes(1);
    expect(service.isProbeDone()).toBe(false);

    resolvePull();
    await flushPromises();

    expect(readiness.markLocalDecision).toHaveBeenCalledTimes(1);
    expect(service.isProbeDone()).toBe(true);
  });

  it('本地读取失败时应上报失败代次，由 handoff safety 有界兜底', async () => {
    const loadFromLocal = vi.fn().mockRejectedValue(new Error('local read failed'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const checkGate = vi.fn();
    const userIdSignal = signal<string | null>('user-1');
    const readiness = {
      beginLocalDecision: vi.fn(() => 9),
      markLocalDecision: vi.fn(),
      markLocalDecisionFailed: vi.fn(),
    };

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        {
          provide: AuthService,
          useValue: {
            currentUserId: userIdSignal,
            captureAuthIdentityFence: () => 'generation-1',
          },
        },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        { provide: StartupGateHandoffReadinessService, useValue: readiness },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.initialize();
    await flushPromises();

    expect(readiness.markLocalDecisionFailed).toHaveBeenCalledWith('user-1', 9);
    expect(checkGate).not.toHaveBeenCalled();
    expect(service.isProbeDone()).toBe(true);
  });

  it('应将真实 FocusMode lazy-load failure 幂等上报给当前 owner scope', () => {
    const readiness = { markLazyLoadFailed: vi.fn() };
    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        {
          provide: AuthService,
          useValue: {
            currentUserId: signal<string | null>('user-1'),
            captureAuthIdentityFence: () => 'generation-3',
          },
        },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal: vi.fn(), pullChanges: vi.fn() } },
        { provide: GateService, useValue: { checkGate: vi.fn(), state: gateState } },
        { provide: StartupGateHandoffReadinessService, useValue: readiness },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    expect(service.reportFocusModeLoadFailure()).toBeUndefined();
    expect(readiness.markLazyLoadFailed).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-3',
    );
  });

  it('ignores stale lazy-load failure origins after owner identity changes', () => {
    const readiness = { markLazyLoadFailed: vi.fn() };
    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        {
          provide: AuthService,
          useValue: {
            currentUserId: vi.fn(() => 'user-1'),
            captureAuthIdentityFence: () => 'generation-4',
          },
        },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal: vi.fn(), pullChanges: vi.fn() } },
        { provide: GateService, useValue: { checkGate: vi.fn(), state: gateState } },
        { provide: StartupGateHandoffReadinessService, useValue: readiness },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    service.reportStartupLazyLoadFailure('signal-effects-controller-load', {
      ownerId: 'user-1',
      ownerFence: 'user-1:generation-3',
    });
    service.reportStartupLazyLoadFailure('signal-effects-controller-load', {
      ownerId: 'user-2',
      ownerFence: 'user-2:generation-4',
    });
    expect(readiness.markLazyLoadFailed).not.toHaveBeenCalled();

    service.reportStartupLazyLoadFailure('signal-effects-controller-load', {
      ownerId: 'user-1',
      ownerFence: 'user-1:generation-4',
    });
    expect(readiness.markLazyLoadFailed).toHaveBeenCalledOnce();
    expect(readiness.markLazyLoadFailed).toHaveBeenCalledWith(
      'user-1',
      'user-1:generation-4',
    );
  });

  it('首次恢复时若 currentUserId 尚未回填，应回退到持久化 session hint 完成 gate 复核', async () => {
    const loadFromLocal = vi.fn().mockResolvedValue([]);
    const checkGate = vi.fn(() => gateState.set('reviewing'));
    const pullChanges = vi.fn().mockResolvedValue(undefined);
    const userIdSignal = signal<string | null>(null);

    const injector = Injector.create({
      providers: [
        { provide: FocusStartupProbeService, useClass: FocusStartupProbeService },
        {
          provide: AuthService,
          useValue: {
            currentUserId: userIdSignal,
            peekPersistedSessionIdentity: () => ({ userId: 'user-1' }),
            peekPersistedOwnerHint: () => 'user-1',
          },
        },
        { provide: BlackBoxSyncService, useValue: { loadFromLocal, pullChanges } },
        { provide: GateService, useValue: { checkGate, state: gateState } },
        {
          provide: LoggerService,
          useValue: {
            category: () => ({
              debug: vi.fn(),
              warn: vi.fn(),
              info: vi.fn(),
              error: vi.fn(),
            }),
          },
        },
      ],
    });

    const service = injector.get(FocusStartupProbeService);
    await service.recheckGate({ source: 'resume-local' });

    expect(loadFromLocal).toHaveBeenCalledTimes(1);
    expect(pullChanges).toHaveBeenCalledWith({
      reason: 'gate-review',
      force: true,
      expectedUserId: 'user-1',
    });
    expect(checkGate).toHaveBeenCalledTimes(2);
    expect(service.hasPendingGateWork()).toBe(true);
  });
});
