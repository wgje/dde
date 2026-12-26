/**
 * Vitest 全局 mocks（无 Angular 初始化）
 *
 * 目的：让不同的 Vitest 配置可以选择不同的 Angular TestBed 初始化方式，
 * 但共享同一套 Supabase/Sentry/浏览器 API mocks。
 */
import { vi, beforeEach, afterEach } from 'vitest';
import 'fake-indexeddb/auto';
import { createBrowserStorageResetController } from './test-setup-browser-storage.mock';
import { resetBrowserNetworkSuspensionTrackingForTests } from './utils/browser-network-suspension';
export { createMockDestroyRef } from './test-setup-destroy-ref.mock';

// ============================================
// 🔒 全局模块 Mock（在任何导入之前）
// ============================================

// ============================================
// Supabase Mock - 完整版（支持链式调用 + Storage + Realtime）
// @see docs/test-architecture-modernization-plan.md Section 2.3.2
// ============================================

/**
 * 创建可链式调用的查询 Mock
 * 支持任意深度的链式调用
 */
const createChainableQuery = (defaultResponse = { data: null, error: null }) => {
  const mock: Record<string, unknown> = {};

  // 链式方法（返回 this）
  const chainMethods = [
    'select', 'insert', 'update', 'upsert', 'delete',
    'eq', 'neq', 'gt', 'gte', 'lt', 'lte',
    'like', 'ilike', 'is', 'in', 'contains', 'containedBy',
    'order', 'limit', 'range', 'filter', 'not', 'or', 'and',
    'textSearch', 'match', 'overlaps', 'rangeGt', 'rangeLt',
  ];
  
  chainMethods.forEach(method => {
    mock[method] = vi.fn().mockReturnValue(mock);
  });
  
  // 终结方法（返回 Promise）
  mock.single = vi.fn().mockResolvedValue(defaultResponse);
  mock.maybeSingle = vi.fn().mockResolvedValue(defaultResponse);
  mock.throwOnError = vi.fn().mockReturnValue(mock);
  
  // 支持 await query 直接返回结果
  mock.then = (resolve: (value: unknown) => void) => 
    Promise.resolve(defaultResponse).then(resolve);

  return mock;
};

// 默认查询 mock（向后兼容）
const mockSupabaseQuery = createChainableQuery();

// Realtime Channel Mock（增强版）
const mockSupabaseChannel = {
  on: vi.fn().mockReturnThis(),
  subscribe: vi.fn((callback?: (status: string) => void) => {
    if (callback) callback('SUBSCRIBED');
    return mockSupabaseChannel;
  }),
  unsubscribe: vi.fn().mockResolvedValue('ok'),
  send: vi.fn().mockResolvedValue('ok'),
  track: vi.fn().mockResolvedValue('ok'),
  untrack: vi.fn().mockResolvedValue('ok'),
  // 模拟事件触发（用于测试）
  _trigger: (event: string, payload?: unknown) => {
    // 可在测试中使用
    return { event, payload };
  },
};

// Storage Bucket Mock
const createStorageBucketMock = (_bucketName: string) => ({
  upload: vi.fn().mockResolvedValue({ 
    data: { path: 'mock-path', id: 'mock-id', fullPath: 'mock-bucket/mock-path' }, 
    error: null 
  }),
  download: vi.fn().mockResolvedValue({ 
    data: new Blob(['mock content'], { type: 'text/plain' }), 
    error: null 
  }),
  remove: vi.fn().mockResolvedValue({ data: [{ name: 'mock-file' }], error: null }),
  list: vi.fn().mockResolvedValue({ data: [], error: null }),
  move: vi.fn().mockResolvedValue({ data: { message: 'moved' }, error: null }),
  copy: vi.fn().mockResolvedValue({ data: { path: 'new-path' }, error: null }),
  getPublicUrl: vi.fn().mockReturnValue({ 
    data: { publicUrl: 'https://mock-storage.supabase.co/mock-path' } 
  }),
  createSignedUrl: vi.fn().mockResolvedValue({ 
    data: { signedUrl: 'https://mock-storage.supabase.co/mock-signed-url' }, 
    error: null 
  }),
  createSignedUrls: vi.fn().mockResolvedValue({ data: [], error: null }),
  createSignedUploadUrl: vi.fn().mockResolvedValue({ 
    data: { signedUrl: 'https://mock-storage.supabase.co/mock-upload-url', path: 'mock-path', token: 'mock-token' }, 
    error: null 
  }),
  uploadToSignedUrl: vi.fn().mockResolvedValue({ data: { path: 'mock-path' }, error: null }),
});

// Storage Mock
const mockSupabaseStorage = {
  from: vi.fn((bucket: string) => createStorageBucketMock(bucket)),
  listBuckets: vi.fn().mockResolvedValue({ data: [], error: null }),
  getBucket: vi.fn().mockResolvedValue({ data: { id: 'mock-bucket', name: 'mock-bucket' }, error: null }),
  createBucket: vi.fn().mockResolvedValue({ data: { name: 'new-bucket' }, error: null }),
  updateBucket: vi.fn().mockResolvedValue({ data: { message: 'updated' }, error: null }),
  deleteBucket: vi.fn().mockResolvedValue({ data: { message: 'deleted' }, error: null }),
  emptyBucket: vi.fn().mockResolvedValue({ data: { message: 'emptied' }, error: null }),
};

// Auth Mock（增强版）
const mockSupabaseAuth = {
  getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
  getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
  onAuthStateChange: vi.fn(() => ({
    data: {
      subscription: { unsubscribe: vi.fn() },
    },
  })),
  signInWithPassword: vi.fn().mockResolvedValue({ data: { session: null, user: null }, error: null }),
  signUp: vi.fn().mockResolvedValue({ data: { session: null, user: null }, error: null }),
  signOut: vi.fn().mockResolvedValue({ error: null }),
  signInWithOAuth: vi.fn().mockResolvedValue({ data: { provider: 'google', url: 'mock-url' }, error: null }),
  signInWithOtp: vi.fn().mockResolvedValue({ data: { messageId: 'mock-id' }, error: null }),
  verifyOtp: vi.fn().mockResolvedValue({ data: { session: null, user: null }, error: null }),
  refreshSession: vi.fn().mockResolvedValue({ data: { session: null, user: null }, error: null }),
  updateUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
  resetPasswordForEmail: vi.fn().mockResolvedValue({ data: {}, error: null }),
  setSession: vi.fn().mockResolvedValue({ data: { session: null, user: null }, error: null }),
  exchangeCodeForSession: vi.fn().mockResolvedValue({ data: { session: null, user: null }, error: null }),
};

// 完整的 Supabase Client Mock
const mockSupabaseClient = {
  from: vi.fn((_table?: string) => mockSupabaseQuery),
  rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
  channel: vi.fn(() => mockSupabaseChannel),
  removeChannel: vi.fn().mockResolvedValue('ok'),
  removeAllChannels: vi.fn().mockResolvedValue([]),
  getChannels: vi.fn().mockReturnValue([]),
  auth: mockSupabaseAuth,
  storage: mockSupabaseStorage,
  // Realtime 相关
  realtime: {
    connect: vi.fn(),
    disconnect: vi.fn(),
    setAuth: vi.fn(),
  },
  // Functions（Edge Functions）
  functions: {
    invoke: vi.fn().mockResolvedValue({ data: null, error: null }),
  },
};

// 导出 mock 实例（供测试中直接访问）
export { mockSupabaseClient, mockSupabaseQuery, mockSupabaseChannel, mockSupabaseStorage, mockSupabaseAuth };

vi.mock('@supabase/supabase-js', () => {
  return {
    createClient: vi.fn(() => mockSupabaseClient),
  };
});

// 全局 Sentry Mock - 避免 SDK 初始化和网络调用
const sentryMock = (() => {
  const mockScope = { setExtras: vi.fn(), setTag: vi.fn(), setLevel: vi.fn() };
  return {
    init: vi.fn(),
    captureException: vi.fn().mockReturnValue('mock-event-id'),
    captureMessage: vi.fn().mockReturnValue('mock-event-id'),
    addBreadcrumb: vi.fn(),
    withScope: vi.fn((callback: (scope: unknown) => void) => callback(mockScope)),
    setUser: vi.fn(),
    setTag: vi.fn(),
    setExtra: vi.fn(),
    setContext: vi.fn(),
    metrics: {
      count: vi.fn(),
      gauge: vi.fn(),
      distribution: vi.fn(),
    },
    browserTracingIntegration: vi.fn(() => ({})),
    spanStreamingIntegration: vi.fn(() => ({})),
    withStreamedSpan: vi.fn(callback => callback),
    replayIntegration: vi.fn(() => ({})),
    ErrorBoundary: vi.fn(({ children }: { children: unknown }) => children),
    TraceService: class MockTraceService { ngOnDestroy = vi.fn(); },
  };
})();

// 导出 sentryMock 以便测试使用
export { sentryMock };

/**
 * Mock SentryLazyLoaderService
 * 用于替换 inject(SentryLazyLoaderService)
 */
export const mockSentryLazyLoaderService = {
  captureException: vi.fn().mockResolvedValue('mock-event-id'),
  captureMessage: vi.fn().mockResolvedValue('mock-event-id'),
  captureExpectedState: vi.fn(),
  addBreadcrumb: vi.fn().mockResolvedValue(undefined),
  withScope: vi.fn((callback: (scope: unknown) => void) => {
    const mockScope = { setExtras: vi.fn(), setTag: vi.fn(), setLevel: vi.fn() };
    callback(mockScope);
    return Promise.resolve();
  }),
  setContext: vi.fn().mockResolvedValue(undefined),
  setExtra: vi.fn().mockResolvedValue(undefined),
  setTag: vi.fn().mockResolvedValue(undefined),
  setUser: vi.fn().mockResolvedValue(undefined),
  setMeasurement: vi.fn(),  // 新增：Web Vitals 使用
  recordMetricDistribution: vi.fn(),
  recordMetricCount: vi.fn(),
  traceOperation: vi.fn((_options, callback) => callback()),
  loadSentry: vi.fn().mockResolvedValue(sentryMock),
};

vi.mock('@sentry/angular', () => {
  const mockScope = { setExtras: vi.fn(), setTag: vi.fn(), setLevel: vi.fn() };
  return {
    ...sentryMock,
    withScope: vi.fn((callback: (scope: unknown) => void) => callback(mockScope)),
  };
});

// ============================================
// 浏览器 API Mock（轻量级，单例）
// ============================================

// localStorage mock
const localStorageStore: Record<string, string> = {};
const localStorageMock = {
  getItem: (key: string) => localStorageStore[key] ?? null,
  setItem: (key: string, value: string) => {
    localStorageStore[key] = value;
  },
  removeItem: (key: string) => {
    delete localStorageStore[key];
  },
  clear: () => {
    Object.keys(localStorageStore).forEach(k => delete localStorageStore[k]);
  },
  get length() {
    return Object.keys(localStorageStore).length;
  },
  key: (index: number) => Object.keys(localStorageStore)[index] || null,
};

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
  configurable: true,
});

// sessionStorage mock（node 环境下可能不存在）
const sessionStorageStore: Record<string, string> = {};
const sessionStorageMock = {
  getItem: (key: string) => sessionStorageStore[key] ?? null,
  setItem: (key: string, value: string) => {
    sessionStorageStore[key] = value;
  },
  removeItem: (key: string) => {
    delete sessionStorageStore[key];
  },
  clear: () => {
    Object.keys(sessionStorageStore).forEach((key) => delete sessionStorageStore[key]);
  },
  get length() {
    return Object.keys(sessionStorageStore).length;
  },
  key: (index: number) => Object.keys(sessionStorageStore)[index] || null,
};

if (typeof globalThis.sessionStorage === 'undefined') {
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: sessionStorageMock,
    writable: true,
    configurable: true,
  });
}

const { restoreBrowserStorageForTests, clearBrowserStorageForTests } =
  createBrowserStorageResetController();

const ensureNavigator = (): Navigator & Record<string, unknown> => {
  const globalWithNavigator = globalThis as typeof globalThis & { navigator?: Navigator & Record<string, unknown> };
  if (typeof globalWithNavigator.navigator === 'undefined') {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      writable: true,
      configurable: true,
    });
  }
  return globalWithNavigator.navigator as Navigator & Record<string, unknown>;
};

// navigator.onLine mock（node 环境兼容）
const navigatorRef = ensureNavigator();
try {
  Object.defineProperty(navigatorRef, 'onLine', {
    value: true,
    writable: true,
    configurable: true,
  });
} catch {
  (navigatorRef as { onLine?: boolean }).onLine = true;
}

// crypto.randomUUID mock
if (!globalThis.crypto) {
  (globalThis as { crypto: object }).crypto = {};
}
if (!globalThis.crypto.randomUUID) {
  globalThis.crypto.randomUUID = () => {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    }) as `${string}-${string}-${string}-${string}-${string}`;
  };
}

// ============================================
// IndexedDB Mock（轻量级 fallback）
// ============================================

const indexedDBStores: Record<string, Record<string, unknown>> = {};
const isIndexedDbFallback = typeof indexedDB === 'undefined';

if (isIndexedDbFallback) {
  const createMockStore = (storeName: string) => ({
    put: vi.fn((record: { projectId: string }) => {
      const key = record.projectId;
      if (!indexedDBStores[storeName]) indexedDBStores[storeName] = {};
      indexedDBStores[storeName][key] = record;
      return { onsuccess: null, onerror: null };
    }),
    get: vi.fn((key: string) => {
      const result = indexedDBStores[storeName]?.[key] || null;
      return { onsuccess: null, onerror: null, result };
    }),
    getAll: vi.fn(() => {
      const result = Object.values(indexedDBStores[storeName] || {});
      return { onsuccess: null, onerror: null, result };
    }),
    delete: vi.fn((key: string) => {
      if (indexedDBStores[storeName]) delete indexedDBStores[storeName][key];
      return { onsuccess: null, onerror: null };
    }),
    count: vi.fn(() => {
      const result = Object.keys(indexedDBStores[storeName] || {}).length;
      return { onsuccess: null, onerror: null, result };
    }),
  });

  const indexedDBMock = {
    open: vi.fn(() => {
      const request = {
        result: {
          objectStoreNames: { contains: vi.fn(() => true) },
          transaction: vi.fn((_storeNames: string[]) => ({
            objectStore: vi.fn((name: string) => createMockStore(name)),
          })),
          close: vi.fn(),
        },
        error: null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onupgradeneeded: null as ((event: { target: { result: unknown } }) => void) | null,
      };

      if (typeof queueMicrotask === 'function') {
        queueMicrotask(() => request.onsuccess?.());
      } else {
        Promise.resolve().then(() => request.onsuccess?.());
      }
      return request;
    }),
  };

  Object.defineProperty(globalThis, 'indexedDB', {
    value: indexedDBMock,
    writable: true,
    configurable: true,
  });
}

// ============================================
// 清理函数
// ============================================

const initialDocumentVisibilityStateDescriptor = typeof document === 'undefined'
  ? undefined
  : Object.getOwnPropertyDescriptor(document, 'visibilityState');

function resetDocumentVisibilityForTests(): void {
  if (typeof document === 'undefined') return;

  if (initialDocumentVisibilityStateDescriptor) {
    Object.defineProperty(document, 'visibilityState', initialDocumentVisibilityStateDescriptor);
  }

  if (document.visibilityState !== 'visible') {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  }
}

function resetIndexedDatabasesForTests(): void {
  if (isIndexedDbFallback) {
    Object.keys(indexedDBStores).forEach(k => delete indexedDBStores[k]);
  }
}

type VitestMockFunction = ReturnType<typeof vi.fn>;

function asVitestMock(value: unknown): VitestMockFunction {
  return value as VitestMockFunction;
}

function resetChainableSupabaseQueryMock(): void {
  const defaultResponse = { data: null, error: null };
  const chainMethods = [
    'select', 'insert', 'update', 'upsert', 'delete',
    'eq', 'neq', 'gt', 'gte', 'lt', 'lte',
    'like', 'ilike', 'is', 'in', 'contains', 'containedBy',
    'order', 'limit', 'range', 'filter', 'not', 'or', 'and',
    'textSearch', 'match', 'overlaps', 'rangeGt', 'rangeLt',
  ];

  for (const method of chainMethods) {
    asVitestMock(mockSupabaseQuery[method]).mockReset();
    asVitestMock(mockSupabaseQuery[method]).mockReturnValue(mockSupabaseQuery);
  }

  asVitestMock(mockSupabaseQuery.single).mockReset();
  asVitestMock(mockSupabaseQuery.single).mockResolvedValue(defaultResponse);
  asVitestMock(mockSupabaseQuery.maybeSingle).mockReset();
  asVitestMock(mockSupabaseQuery.maybeSingle).mockResolvedValue(defaultResponse);
  asVitestMock(mockSupabaseQuery.throwOnError).mockReset();
  asVitestMock(mockSupabaseQuery.throwOnError).mockReturnValue(mockSupabaseQuery);
  mockSupabaseQuery.then = (resolve: (value: unknown) => void) =>
    Promise.resolve(defaultResponse).then(resolve);
}

function resetSupabaseMocksForTests(): void {
  resetChainableSupabaseQueryMock();
  resetSupabaseClientMocksForTests();
  resetSupabaseAuthMocksForTests();
  resetSupabaseStorageMocksForTests();
  resetSupabaseChannelMocksForTests();
}

function resetSupabaseClientMocksForTests(): void {
  mockSupabaseClient.from.mockReset();
  mockSupabaseClient.from.mockImplementation((_table?: string) => mockSupabaseQuery);
  mockSupabaseClient.rpc.mockReset();
  mockSupabaseClient.rpc.mockResolvedValue({ data: null, error: null });
  mockSupabaseClient.channel.mockReset();
  mockSupabaseClient.channel.mockImplementation(() => mockSupabaseChannel);
  mockSupabaseClient.removeChannel.mockReset();
  mockSupabaseClient.removeChannel.mockResolvedValue('ok');
  mockSupabaseClient.removeAllChannels.mockReset();
  mockSupabaseClient.removeAllChannels.mockResolvedValue([]);
  mockSupabaseClient.getChannels.mockReset();
  mockSupabaseClient.getChannels.mockReturnValue([]);
  mockSupabaseClient.realtime.connect.mockReset();
  mockSupabaseClient.realtime.disconnect.mockReset();
  mockSupabaseClient.realtime.setAuth.mockReset();
  mockSupabaseClient.functions.invoke.mockReset();
  mockSupabaseClient.functions.invoke.mockResolvedValue({ data: null, error: null });
}

function resetSupabaseAuthMocksForTests(): void {
  mockSupabaseAuth.getSession.mockReset();
  mockSupabaseAuth.getSession.mockResolvedValue({ data: { session: null }, error: null });
  mockSupabaseAuth.getUser.mockReset();
  mockSupabaseAuth.getUser.mockResolvedValue({ data: { user: null }, error: null });
  mockSupabaseAuth.onAuthStateChange.mockReset();
  mockSupabaseAuth.onAuthStateChange.mockImplementation(() => ({
    data: {
      subscription: { unsubscribe: vi.fn() },
    },
  }));
  mockSupabaseAuth.signInWithPassword.mockReset();
  mockSupabaseAuth.signInWithPassword.mockResolvedValue({ data: { session: null, user: null }, error: null });
  mockSupabaseAuth.signUp.mockReset();
  mockSupabaseAuth.signUp.mockResolvedValue({ data: { session: null, user: null }, error: null });
  mockSupabaseAuth.signOut.mockReset();
  mockSupabaseAuth.signOut.mockResolvedValue({ error: null });
  mockSupabaseAuth.signInWithOAuth.mockReset();
  mockSupabaseAuth.signInWithOAuth.mockResolvedValue({ data: { provider: 'google', url: 'mock-url' }, error: null });
  mockSupabaseAuth.signInWithOtp.mockReset();
  mockSupabaseAuth.signInWithOtp.mockResolvedValue({ data: { messageId: 'mock-id' }, error: null });
  mockSupabaseAuth.verifyOtp.mockReset();
  mockSupabaseAuth.verifyOtp.mockResolvedValue({ data: { session: null, user: null }, error: null });
  mockSupabaseAuth.refreshSession.mockReset();
  mockSupabaseAuth.refreshSession.mockResolvedValue({ data: { session: null, user: null }, error: null });
  mockSupabaseAuth.updateUser.mockReset();
  mockSupabaseAuth.updateUser.mockResolvedValue({ data: { user: null }, error: null });
  mockSupabaseAuth.resetPasswordForEmail.mockReset();
  mockSupabaseAuth.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
  mockSupabaseAuth.setSession.mockReset();
  mockSupabaseAuth.setSession.mockResolvedValue({ data: { session: null, user: null }, error: null });
  mockSupabaseAuth.exchangeCodeForSession.mockReset();
  mockSupabaseAuth.exchangeCodeForSession.mockResolvedValue({ data: { session: null, user: null }, error: null });
}

function resetSupabaseStorageMocksForTests(): void {
  mockSupabaseStorage.from.mockReset();
  mockSupabaseStorage.from.mockImplementation((bucket: string) => createStorageBucketMock(bucket));
  mockSupabaseStorage.listBuckets.mockReset();
  mockSupabaseStorage.listBuckets.mockResolvedValue({ data: [], error: null });
  mockSupabaseStorage.getBucket.mockReset();
  mockSupabaseStorage.getBucket.mockResolvedValue({ data: { id: 'mock-bucket', name: 'mock-bucket' }, error: null });
  mockSupabaseStorage.createBucket.mockReset();
  mockSupabaseStorage.createBucket.mockResolvedValue({ data: { name: 'new-bucket' }, error: null });
  mockSupabaseStorage.updateBucket.mockReset();
  mockSupabaseStorage.updateBucket.mockResolvedValue({ data: { message: 'updated' }, error: null });
  mockSupabaseStorage.deleteBucket.mockReset();
  mockSupabaseStorage.deleteBucket.mockResolvedValue({ data: { message: 'deleted' }, error: null });
  mockSupabaseStorage.emptyBucket.mockReset();
  mockSupabaseStorage.emptyBucket.mockResolvedValue({ data: { message: 'emptied' }, error: null });
}

function resetSupabaseChannelMocksForTests(): void {
  mockSupabaseChannel.on.mockReset();
  mockSupabaseChannel.on.mockReturnThis();
  mockSupabaseChannel.subscribe.mockReset();
  mockSupabaseChannel.subscribe.mockImplementation((callback?: (status: string) => void) => {
    if (callback) callback('SUBSCRIBED');
    return mockSupabaseChannel;
  });
  mockSupabaseChannel.unsubscribe.mockReset();
  mockSupabaseChannel.unsubscribe.mockResolvedValue('ok');
  mockSupabaseChannel.send.mockReset();
  mockSupabaseChannel.send.mockResolvedValue('ok');
  mockSupabaseChannel.track.mockReset();
  mockSupabaseChannel.track.mockResolvedValue('ok');
  mockSupabaseChannel.untrack.mockReset();
  mockSupabaseChannel.untrack.mockResolvedValue('ok');
}

export async function resetMocks() {
  restoreBrowserStorageForTests();
  clearBrowserStorageForTests();
  resetDocumentVisibilityForTests();
  resetIndexedDatabasesForTests();

  // 只清理 setup 内部的全局 mock，避免全局 clearAllMocks 的性能开销。
  sentryMock.captureException.mockClear();
  sentryMock.captureMessage.mockClear();
  sentryMock.addBreadcrumb.mockClear();
  sentryMock.init.mockClear();
  
  // SentryLazyLoaderService mock
  mockSentryLazyLoaderService.captureException.mockClear();
  mockSentryLazyLoaderService.captureMessage.mockClear();
  mockSentryLazyLoaderService.captureExpectedState.mockClear();
  mockSentryLazyLoaderService.addBreadcrumb.mockClear();
  mockSentryLazyLoaderService.withScope.mockClear();
  mockSentryLazyLoaderService.setUser.mockClear();
  resetSupabaseMocksForTests();
}

beforeEach(async () => {
  await resetMocks();
});

// ============================================
// 全局污染检测（事件监听/定时器）
// ============================================

type ListenerRegistry = Map<string, Set<EventListenerOrEventListenerObject>>;

const POLLUTION_GUARD_ENABLED = process.env.VITEST_POLLUTION_GUARD !== '0';
const POLLUTION_GUARD_STRICT = process.env.VITEST_POLLUTION_STRICT === '1';

type PollutionGuardConfig = {
  disabled: boolean;
  ignoreEventTypes: Set<string>;
  ignoreTargets: Set<EventTarget>;
};

const pollutionGuardConfig: PollutionGuardConfig = {
  disabled: false,
  ignoreEventTypes: new Set<string>(),
  ignoreTargets: new Set<EventTarget>(),
};

export const disablePollutionGuard = () => {
  pollutionGuardConfig.disabled = true;
};

export const enablePollutionGuard = () => {
  pollutionGuardConfig.disabled = false;
};

const listenerRegistry = new Map<EventTarget, ListenerRegistry>();
const eventPatches = new Map<EventTarget, { add: EventTarget['addEventListener']; remove: EventTarget['removeEventListener'] }>();

const patchEventTarget = (target: EventTarget | null | undefined) => {
  if (!target || eventPatches.has(target)) return;
  if (!('addEventListener' in (target as object)) || !('removeEventListener' in (target as object))) return;
  const originalAdd = target.addEventListener.bind(target);
  const originalRemove = target.removeEventListener.bind(target);

  eventPatches.set(target, { add: originalAdd, remove: originalRemove });

  target.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
    if (listener && POLLUTION_GUARD_ENABLED && !pollutionGuardConfig.disabled) {
      if (pollutionGuardConfig.ignoreEventTypes.has(type) || pollutionGuardConfig.ignoreTargets.has(target)) {
        return originalAdd(type, listener as EventListenerOrEventListenerObject, options as AddEventListenerOptions);
      }
      const registry = listenerRegistry.get(target) ?? new Map();
      const listeners = registry.get(type) ?? new Set();
      listeners.add(listener);
      registry.set(type, listeners);
      listenerRegistry.set(target, registry);
    }
    return originalAdd(type, listener as EventListenerOrEventListenerObject, options as AddEventListenerOptions);
  }) as EventTarget['addEventListener'];

  target.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
    if (listener && POLLUTION_GUARD_ENABLED && !pollutionGuardConfig.disabled) {
      if (pollutionGuardConfig.ignoreEventTypes.has(type) || pollutionGuardConfig.ignoreTargets.has(target)) {
        return originalRemove(type, listener as EventListenerOrEventListenerObject, options as EventListenerOptions);
      }
      const registry = listenerRegistry.get(target);
      const listeners = registry?.get(type);
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) registry?.delete(type);
    }
    return originalRemove(type, listener as EventListenerOrEventListenerObject, options as EventListenerOptions);
  }) as EventTarget['removeEventListener'];
};

if (typeof window !== 'undefined') {
  patchEventTarget(window);
}
if (typeof document !== 'undefined') {
  patchEventTarget(document);
}
patchEventTarget(globalThis as unknown as EventTarget);

const cleanupEventListeners = () => {
  if (!POLLUTION_GUARD_ENABLED || pollutionGuardConfig.disabled) return;
  listenerRegistry.forEach((registry, target) => {
    const patch = eventPatches.get(target);
    if (!patch) return;
    registry.forEach((listeners, type) => {
      listeners.forEach(listener => {
        try {
          patch.remove(type, listener);
        } catch {
          // noop
        }
      });
    });
  });
  listenerRegistry.clear();
};

const checkLeakWarning = (message: string) => {
  if (!POLLUTION_GUARD_ENABLED || pollutionGuardConfig.disabled) return;
  if (POLLUTION_GUARD_STRICT) {
    throw new Error(message);
  }
  console.warn(message);
};

const normalizeTimersAfterEach = () => {
  // 防止某些用例遗漏 useRealTimers，导致后续文件/用例超时或行为异常。
  if (typeof vi.isFakeTimers !== 'function' || !vi.isFakeTimers()) {
    return;
  }

  if (typeof vi.clearAllTimers === 'function') {
    vi.clearAllTimers();
  }
  vi.useRealTimers();
};

afterEach(() => {
  if (!POLLUTION_GUARD_ENABLED || pollutionGuardConfig.disabled) {
    resetBrowserNetworkSuspensionTrackingForTests();
    normalizeTimersAfterEach();
    return;
  }

  resetBrowserNetworkSuspensionTrackingForTests();

  const leakedListeners = Array.from(listenerRegistry.values())
    .reduce((count, registry) => {
      registry.forEach(listeners => {
        count += listeners.size;
      });
      return count;
    }, 0);

  if (leakedListeners > 0) {
    checkLeakWarning(`[PollutionGuard] 检测到 ${leakedListeners} 个未清理的事件监听器`);
  }

  if (typeof vi.isFakeTimers === 'function' && vi.isFakeTimers()) {
    const pendingTimers = typeof vi.getTimerCount === 'function' ? vi.getTimerCount() : 0;
    if (pendingTimers > 0) {
      checkLeakWarning(`[PollutionGuard] 检测到 ${pendingTimers} 个未清理的定时器`);
    }
  }

  cleanupEventListeners();
  normalizeTimersAfterEach();
});
