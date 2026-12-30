/**
 * StorageQuotaService - 存储配额监控与保护服务
 * 
 * 【v5.9 数据保护】
 * 职责：
 * - 监控 localStorage 和 IndexedDB 的使用量
 * - 达到警告/危险阈值时通知用户
 * - 提供可清理项目列表
 * - 紧急情况触发自动清理
 * - 上报配额接近上限的事件到 Sentry
 * 
 * 设计理念：
 * - 定期检查，不打扰用户（冷却期 1 小时）
 * - 危险阈值时主动提醒，提供清理选项
 * - 配额溢出时自动清理过期缓存
 */
import { Injectable, inject, signal, computed, OnDestroy } from '@angular/core';
import { LoggerService } from './logger.service';
import { ToastService } from './toast.service';
import { SentryLazyLoaderService } from './sentry-lazy-loader.service';
import { STORAGE_QUOTA_CONFIG } from '../config/sync.config';

/**
 * 存储配额级别
 */
export type QuotaLevel = 'normal' | 'warning' | 'critical';

/**
 * 存储使用报告
 */
const ORIGIN_STORAGE_WARNING_RATIO = 0.85;
const ORIGIN_STORAGE_CRITICAL_RATIO = 0.95;

/**
 * StorageEstimate.usage is origin-wide: it includes IndexedDB, Cache Storage,
 * Service Worker caches, and localStorage. indexedDBUsed is populated only
 * from usageDetails.indexedDB and stays zero when that subtotal is unavailable.
 */
export interface StorageUsageReport {
  /** Same-origin storage usage in bytes. */
  originStorageUsed: number;
  /** Same-origin storage quota in bytes; zero means unavailable. */
  originStorageQuota: number;
  /** Same-origin usage level calculated from the real quota. */
  originStorageLevel: QuotaLevel;
  /** localStorage bytes. */
  localStorageUsed: number;
  /** localStorage 配额级别 */
  localStorageLevel: QuotaLevel;
  /** IndexedDB 已用字节 */
  indexedDBUsed: number;
  /** IndexedDB 配额级别 */
  indexedDBLevel: QuotaLevel;
  /** Origin quota compatibility alias; same as originStorageQuota. */
  indexedDBQuota: number;
  /** 检查时间戳 */
  checkedAt: string;
}

/**
 * 可清理项目
 */
export interface CleanableItem {
  /** 项目类型 */
  type: 'localStorage' | 'indexedDB';
  /** 存储键名 */
  key: string;
  /** 描述 */
  description: string;
  /** 预估可释放大小（字节） */
  estimatedSize: number;
  /** 是否安全清理（不影响核心数据） */
  safe: boolean;
}

export interface StorageQuotaCleanupResult {
  cleaned: number;
  freedBytes: number;
  failed: number;
}

@Injectable({
  providedIn: 'root'
})
export class StorageQuotaService implements OnDestroy {
  private readonly logger = inject(LoggerService).category('StorageQuota');
  private readonly toast = inject(ToastService);
  private readonly sentryLazyLoader = inject(SentryLazyLoaderService);

  /** 最新的存储使用报告 */
  private readonly _report = signal<StorageUsageReport | null>(null);
  readonly report = computed(() => this._report());

  /** 当前配额级别（取两者中更严重的） */
  readonly overallLevel = computed<QuotaLevel>(() => {
    const r = this._report();
    if (!r) return 'normal';
    if (r.localStorageLevel === 'critical'
      || r.indexedDBLevel === 'critical'
      || r.originStorageLevel === 'critical') return 'critical';
    if (r.localStorageLevel === 'warning'
      || r.indexedDBLevel === 'warning'
      || r.originStorageLevel === 'warning') return 'warning';
    return 'normal';
  });

  /** 是否处于危险状态 */
  readonly isCritical = computed(() => this.overallLevel() === 'critical');

  /** 定期检查定时器 */
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private checkQuotaPromise: Promise<StorageUsageReport> | null = null;

  /** 上次警告 Toast 时间（冷却控制） */
  private lastWarningTime = 0;

  /** 是否已初始化 */
  private initialized = false;
  private destroyed = false;
  private lastCleanupFailure: unknown = null;

  /**
   * 初始化配额监控
   * 应在应用启动时调用
   */
  async initialize(): Promise<void> {
    if (this.initialized || this.destroyed) return;
    this.initialized = true;

    this.logger.info('存储配额监控服务初始化');

    // 启动时立即检查一次
    if (STORAGE_QUOTA_CONFIG.CHECK_ON_STARTUP) {
      await this.checkQuota();
      if (this.destroyed) return;
    }

    // 启动定期检查
    this.checkTimer = setInterval(() => {
      void this.checkQuota();
    }, STORAGE_QUOTA_CONFIG.CHECK_INTERVAL);
  }

  ngOnDestroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.checkTimer !== null) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
  }

  /**
   * 执行一次配额检查
   */
  async checkQuota(): Promise<StorageUsageReport> {
    if (this.destroyed) {
      return this.createFallbackReport();
    }

    if (this.checkQuotaPromise) {
      return this.checkQuotaPromise;
    }

    this.checkQuotaPromise = this.performQuotaCheck()
      .finally(() => {
        this.checkQuotaPromise = null;
      });

    return this.checkQuotaPromise;
  }

  private async performQuotaCheck(): Promise<StorageUsageReport> {
    try {
      const localStorageUsed = this.measureLocalStorageUsage();
      const {
        used: originStorageUsed,
        quota: originStorageQuota,
        indexedDBUsed,
      } = await this.measureOriginStorageUsage();
      if (this.destroyed) {
        return this.createFallbackReport();
      }

      const localStorageLevel = this.getLevel(
        localStorageUsed,
        STORAGE_QUOTA_CONFIG.LOCALSTORAGE_WARNING_THRESHOLD,
        STORAGE_QUOTA_CONFIG.LOCALSTORAGE_CRITICAL_THRESHOLD
      );

      const originStorageLevel = this.getOriginStorageLevel(
        originStorageUsed,
        originStorageQuota,
      );
      const indexedDBLevel = this.getIndexedDBLevel(indexedDBUsed, originStorageQuota);

      const report: StorageUsageReport = {
        originStorageUsed,
        originStorageQuota,
        originStorageLevel,
        localStorageUsed,
        localStorageLevel,
        indexedDBUsed,
        indexedDBLevel,
        indexedDBQuota: originStorageQuota,
        checkedAt: new Date().toISOString(),
      };

      this._report.set(report);

      // 根据级别执行响应
      this.handleQuotaLevel(report);

      this.logger.debug('配额检查完成', {
        localStorage: `${(localStorageUsed / 1024 / 1024).toFixed(2)}MB (${localStorageLevel})`,
        origin: `${(originStorageUsed / 1024 / 1024).toFixed(2)}MB (${originStorageLevel})`,
        quota: `${(originStorageQuota / 1024 / 1024).toFixed(2)}MB`,
        indexedDB: `${(indexedDBUsed / 1024 / 1024).toFixed(2)}MB (${indexedDBLevel})`,
      });

      return report;
    } catch (error) {
      this.logger.error('配额检查失败', error);
      if (this.destroyed) {
        return this.createFallbackReport();
      }
      // 不抛出，返回空报告
      const fallback = this.createFallbackReport();
      this._report.set(fallback);
      return fallback;
    }
  }

  /**
   * 获取可清理项目列表
   * 识别可以安全清理的本地存储数据
   */
  getCleanableItems(): CleanableItem[] {
    const items: CleanableItem[] = [];
    const storage = this.getAccessibleLocalStorage();
    if (!storage) return [];

    // 扫描 localStorage 中可清理的键
    const safeCleanableKeys = [
      'nanoflow.flowchart-cache',
      'nanoflow.temp-',
      'nanoflow.debug-',
    ];

    const preserveKeys = [
      'nanoflow.auth',
      'nanoflow.preferences',
      'nanoflow.last-project',
      'nanoflow.theme',
      'nanoflow.undo-session',
    ];

    try {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key) continue;

        // 仅扫描 nanoflow 相关的键
        if (!key.startsWith('nanoflow.')) continue;

        const value = storage.getItem(key);
        if (!value) continue;

        const size = new Blob([value]).size;
        const isSafe = safeCleanableKeys.some(prefix => key.startsWith(prefix));
        const isProtected = preserveKeys.some(pk => key === pk);

        if (!isProtected && size > 1024) { // 只列出 > 1KB 的项
          items.push({
            type: 'localStorage',
            key,
            description: isSafe ? `缓存数据 (${key})` : `应用数据 (${key})`,
            estimatedSize: size,
            safe: isSafe,
          });
        }
      }
    } catch {
      return [];
    }

    return items;
  }

  /**
   * 清理指定的可清理项目
   */
  cleanItems(items: CleanableItem[]): StorageQuotaCleanupResult {
    if (this.destroyed) {
      return { cleaned: 0, freedBytes: 0, failed: 0 };
    }

    let cleaned = 0;
    let freedBytes = 0;
    let failed = 0;
    this.lastCleanupFailure = null;

    for (const item of items) {
      if (this.destroyed) {
        break;
      }

      try {
        if (item.type === 'localStorage') {
          localStorage.removeItem(item.key);
          freedBytes += item.estimatedSize;
          cleaned++;
        }
        // IndexedDB 清理由 data-integrity 服务处理
      } catch (error) {
        if (this.lastCleanupFailure === null) {
          this.lastCleanupFailure = error;
        }
        failed++;
        this.logger.warn(`清理失败: ${item.key}`, error);
      }
    }

    if (cleaned > 0) {
      this.logger.info(`已清理 ${cleaned} 项，释放约 ${(freedBytes / 1024).toFixed(1)}KB`);
      // 重新检查配额
      if (!this.destroyed) {
        void this.checkQuota();
      }
    }

    return { cleaned, freedBytes, failed };
  }

  /**
   * 紧急清理：仅清理安全的缓存项
   * 在配额接近溢出时自动执行
   */
  emergencyCleanup(): StorageQuotaCleanupResult {
    if (this.destroyed) {
      return { cleaned: 0, freedBytes: 0, failed: 0 };
    }

    const items = this.getCleanableItems().filter(item => item.safe);
    if (items.length === 0) {
      this.logger.info('存储配额紧急清理无候选');
      return { cleaned: 0, freedBytes: 0, failed: 0 };
    }

    this.logger.warn('执行紧急存储清理');
    const result = this.cleanItems(items);

    if (result.failed > 0) {
      this.sentryLazyLoader.captureException(
        this.lastCleanupFailure ?? new Error('存储配额紧急清理失败'),
        {
          cleanupFailure: true,
          cleaned: result.cleaned,
          freedBytes: result.freedBytes,
          failed: result.failed,
          tags: {
            operation: 'storage.emergency_cleanup',
            eventType: 'persistence_failure',
          },
          fingerprint: ['storage-quota', 'emergency-cleanup-failure'],
        }
      );
    }

    return result;
  }

  // ==================== 私有方法 ====================

  /**
   * 获取可访问的 localStorage 实例
   * 隐私模式或安全策略可能让 getter 抛错，统一按不可用处理
   */
  private getAccessibleLocalStorage(): Storage | null {
    try {
      const storage = globalThis.localStorage;
      return typeof storage === 'undefined' ? null : storage;
    } catch {
      return null; // eslint-disable-line no-restricted-syntax -- localStorage getter 抛错时按不可用降级，避免配额 UI 路径外抛
    }
  }

  /**
   * 测量 localStorage 使用量
   */
  private measureLocalStorageUsage(): number {
    try {
      let totalSize = 0;
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key) continue;
        const value = localStorage.getItem(key);
        if (value) {
          // UTF-16 编码，每个字符 2 字节
          totalSize += (key.length + value.length) * 2;
        }
      }
      return totalSize;
    } catch {
      return 0;
    }
  }

  /**
   * 测量 IndexedDB 使用量
   * 使用 StorageManager API 获取精确数据
   */
  private async measureOriginStorageUsage(): Promise<{
    used: number;
    quota: number;
    indexedDBUsed: number;
  }> {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const estimate = await navigator.storage.estimate();
        const details = (estimate as StorageEstimate & {
          usageDetails?: Record<string, number>;
        }).usageDetails;
        return {
          used: estimate.usage ?? 0,
          quota: estimate.quota ?? 0,
          indexedDBUsed: typeof details?.indexedDB === 'number' ? details.indexedDB : 0,
        };
      }
    } catch {
      // StorageManager API 不可用，返回 0
    }
    return { used: 0, quota: 0, indexedDBUsed: 0 };
  }

  /**
   * 判断配额级别
   */
  private getLevel(used: number, warningThreshold: number, criticalThreshold: number): QuotaLevel {
    if (used >= criticalThreshold) return 'critical';
    if (used >= warningThreshold) return 'warning';
    return 'normal';
  }

  private getOriginStorageLevel(used: number, quota: number): QuotaLevel {
    if (quota <= 0) {
      return this.getLevel(
        used,
        STORAGE_QUOTA_CONFIG.INDEXEDDB_WARNING_THRESHOLD,
        STORAGE_QUOTA_CONFIG.INDEXEDDB_CRITICAL_THRESHOLD,
      );
    }
    if (used >= quota || quota - used <= STORAGE_QUOTA_CONFIG.MIN_FREE_SPACE) return 'critical';
    const ratio = used / quota;
    if (ratio >= ORIGIN_STORAGE_CRITICAL_RATIO) return 'critical';
    if (ratio >= ORIGIN_STORAGE_WARNING_RATIO) return 'warning';
    return 'normal';
  }

  private getIndexedDBLevel(indexedDBUsed: number, quota: number): QuotaLevel {
    if (quota > 0 || indexedDBUsed <= 0) return 'normal';
    return this.getLevel(
      indexedDBUsed,
      STORAGE_QUOTA_CONFIG.INDEXEDDB_WARNING_THRESHOLD,
      STORAGE_QUOTA_CONFIG.INDEXEDDB_CRITICAL_THRESHOLD,
    );
  }

  /**
   * 根据配额级别执行响应操作
   */
  private handleQuotaLevel(report: StorageUsageReport): void {
    if (this.destroyed) {
      return;
    }

    const now = Date.now();
    const cooldownElapsed = now - this.lastWarningTime > STORAGE_QUOTA_CONFIG.WARNING_COOLDOWN;

    if (report.localStorageLevel === 'critical'
      || report.indexedDBLevel === 'critical'
      || report.originStorageLevel === 'critical') {
      // 危险级别：紧急清理 + 强制告警
      this.emergencyCleanup();

      if (cooldownElapsed) {
        this.lastWarningTime = now;
        this.toast.warning(
          '存储空间即将耗尽',
          '请前往设置导出数据备份，或手动清理不需要的项目。'
        );
      }

      this.logger.warn('存储配额达到危险阈值', {
        originStorageUsed: report.originStorageUsed,
        originStorageQuota: report.originStorageQuota,
        originStorageLevel: report.originStorageLevel,
        localStorageUsed: report.localStorageUsed,
        localStorageLevel: report.localStorageLevel,
        indexedDBUsed: report.indexedDBUsed,
        indexedDBLevel: report.indexedDBLevel,
      });
    } else if (report.localStorageLevel === 'warning'
      || report.indexedDBLevel === 'warning'
      || report.originStorageLevel === 'warning') {
      // 警告级别：仅提示
      if (cooldownElapsed) {
        this.lastWarningTime = now;
        this.toast.warning(
          '存储空间不足',
          '建议导出数据备份或清理过期缓存。'
        );
      }
    }
  }

  private createFallbackReport(): StorageUsageReport {
    return {
      originStorageUsed: 0,
      originStorageQuota: 0,
      originStorageLevel: 'normal',
      localStorageUsed: 0,
      localStorageLevel: 'normal',
      indexedDBUsed: 0,
      indexedDBLevel: 'normal',
      indexedDBQuota: 0,
      checkedAt: new Date().toISOString(),
    };
  }
}
