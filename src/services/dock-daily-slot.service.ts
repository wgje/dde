import { Injectable, Signal, WritableSignal, inject } from '@angular/core';
import { PARKING_CONFIG } from '../config/parking.config';
import {
  DailySlotEntry,
  DockSchedulerPhase,
  FragmentDefenseLevel,
  RoutineCompletionMutation,
} from '../models/parking-dock';
import { AuthService } from './auth.service';
import { DockCloudSyncService } from './dock-cloud-sync.service';
import { FocusPreferenceService } from './focus-preference.service';
import { LoggerService } from './logger.service';

export interface DockDailySlotContext {
  dailySlots: WritableSignal<DailySlotEntry[]>;
  dailyResetDate: WritableSignal<string>;
  schedulerPhase: WritableSignal<DockSchedulerPhase>;
  fragmentDefenseLevel: WritableSignal<FragmentDefenseLevel>;
  isFragmentPhase: Signal<boolean>;
  persistCurrentSnapshot: () => Promise<boolean>;
}

@Injectable({ providedIn: 'root' })
export class DockDailySlotService {
  private readonly auth = inject(AuthService);
  private readonly cloudSync = inject(DockCloudSyncService);
  private readonly focusPreferenceService = inject(FocusPreferenceService);
  private readonly logger = inject(LoggerService).category('DockDailySlot');

  private _dailySlots: WritableSignal<DailySlotEntry[]> | null = null;
  private _dailyResetDate: WritableSignal<string> | null = null;
  private _schedulerPhase: WritableSignal<DockSchedulerPhase> | null = null;
  private _fragmentDefenseLevel: WritableSignal<FragmentDefenseLevel> | null = null;
  private _isFragmentPhase: Signal<boolean> | null = null;

  /** 返回已初始化的上下文，未初始化时抛异常 */
  private ctx(): Required<{
    dailySlots: WritableSignal<DailySlotEntry[]>;
    dailyResetDate: WritableSignal<string>;
    schedulerPhase: WritableSignal<DockSchedulerPhase>;
    fragmentDefenseLevel: WritableSignal<FragmentDefenseLevel>;
    isFragmentPhase: Signal<boolean>;
    persistCurrentSnapshot: () => Promise<boolean>;
  }> {
    if (!this._dailySlots || !this._dailyResetDate || !this._schedulerPhase || !this._fragmentDefenseLevel || !this._isFragmentPhase) {
      throw new Error('DockDailySlotService.init() must be called before use');
    }
    return {
      dailySlots: this._dailySlots,
      dailyResetDate: this._dailyResetDate,
      schedulerPhase: this._schedulerPhase,
      fragmentDefenseLevel: this._fragmentDefenseLevel,
      isFragmentPhase: this._isFragmentPhase,
      persistCurrentSnapshot: () => this._ctxPersistCurrentSnapshot(),
    };
  }

  private _ctxPersistCurrentSnapshot: () => Promise<boolean> = () => Promise.resolve(false);

  /**
   * 手动注入上下文信号。
   *
   * **启动顺序依赖**：必须在 `DockEngineService.initSubServices()` 中调用，
   * 早于任何依赖日程/留白状态的操作。上下文中的 WritableSignal 由 Engine 私有持有，
   * 无法通过 Angular DI 注入，因此采用显式 init() 传递。
   */
  init(ctx: DockDailySlotContext): void {
    if (this._dailySlots) {
      this.logger.warn('init() called again — overwriting previous context');
    }
    this._dailySlots = ctx.dailySlots;
    this._dailyResetDate = ctx.dailyResetDate;
    this._schedulerPhase = ctx.schedulerPhase;
    this._fragmentDefenseLevel = ctx.fragmentDefenseLevel;
    this._isFragmentPhase = ctx.isFragmentPhase;
    this._ctxPersistCurrentSnapshot = ctx.persistCurrentSnapshot;
  }

  todayDateKey(now: Date = new Date()): string {
    const rawResetHour = Number(this.focusPreferenceService.preferences().routineResetHourLocal);
    const resetHour = Number.isFinite(rawResetHour)
      ? Math.min(23, Math.max(0, Math.floor(rawResetHour)))
      : PARKING_CONFIG.ROUTINE_RESET_HOUR_DEFAULT;
    const logicalDate = new Date(now);
    if (logicalDate.getHours() < resetHour) {
      logicalDate.setDate(logicalDate.getDate() - 1);
    }
    const year = logicalDate.getFullYear();
    const month = String(logicalDate.getMonth() + 1).padStart(2, '0');
    const day = String(logicalDate.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  hydrateRoutineSlots(updater: (previous: DailySlotEntry[]) => DailySlotEntry[]): void {
    const c = this.ctx();
    const previous = c.dailySlots();
    const next = updater(previous);
    // Newly hydrated routines have zero progress. Date them inside the hydration baseline.
    if (previous.length === 0 && next.length > 0) c.dailyResetDate.set(this.todayDateKey());
    c.dailySlots.set(next);
  }

  async addDailySlot(title: string, maxDailyCount = 1): Promise<string> {
    const c = this.ctx();
    const id = crypto.randomUUID();
    const previousSlots = c.dailySlots();
    const slot: DailySlotEntry = {
      id,
      title: title.trim() || 'Untitled daily task',
      maxDailyCount: Math.max(1, Math.floor(maxDailyCount)),
      todayCompletedCount: 0,
      isEnabled: true,
      createdAt: new Date().toISOString(),
    };
    // An empty Dock has no day-bound progress. Start its first counter on today's logical date.
    const previousResetDate = c.dailyResetDate();
    if (previousSlots.length === 0) c.dailyResetDate.set(this.todayDateKey());
    c.dailySlots.update(prev => [...prev, slot]);
    const persisted = await this.persistSlotMutationOrRollback(c, previousSlots, 'addDailySlot');
    if (!persisted) {
      if (previousSlots.length === 0) c.dailyResetDate.set(previousResetDate);
      return '';
    }

    const userId = this.auth.currentUserId();
    if (userId) {
      this.cloudSync.enqueueRoutineTaskSync(userId, {
        routineId: slot.id,
        title: slot.title,
        triggerCondition: 'any-blank-period',
        maxTimesPerDay: slot.maxDailyCount,
        isEnabled: true,
      });
    }
    return id;
  }

  async setDailySlotEnabled(id: string, enabled: boolean): Promise<boolean> {
    const c = this.ctx();
    const target = c.dailySlots().find(slot => slot.id === id) ?? null;
    if (!target || target.isEnabled === enabled) return Promise.resolve(false);
    const previousSlots = c.dailySlots();
    c.dailySlots.update(prev =>
      prev.map(slot => (slot.id === id ? { ...slot, isEnabled: enabled } : slot)),
    );
    const persisted = await this.persistSlotMutationOrRollback(c, previousSlots, 'setDailySlotEnabled');
    if (!persisted) {
      return false;
    }

    const userId = this.auth.currentUserId();
    if (userId) {
      this.cloudSync.enqueueRoutineTaskSync(userId, {
        routineId: target.id,
        title: target.title,
        triggerCondition: 'any-blank-period',
        maxTimesPerDay: target.maxDailyCount,
        isEnabled: enabled,
      });
    }
    return true;
  }

  async completeDailySlot(id: string): Promise<boolean> {
    const c = this.ctx();
    const target = c.dailySlots().find(slot => slot.id === id) ?? null;
    if (!target) return Promise.resolve(false);
    const previousSlots = c.dailySlots();
    const previousFragmentDefenseLevel = c.fragmentDefenseLevel();
    const previousSchedulerPhase = c.schedulerPhase();
    c.dailySlots.update(prev =>
      prev.map(slot =>
        slot.id === id
          ? { ...slot, todayCompletedCount: Math.min(slot.maxDailyCount, slot.todayCompletedCount + 1) }
          : slot,
      ),
    );
    if (c.isFragmentPhase() && c.fragmentDefenseLevel() >= 3) {
      c.fragmentDefenseLevel.set(4);
      c.schedulerPhase.set('paused');
    }
    const persisted = await this.persistSlotMutationOrRollback(c, previousSlots, 'completeDailySlot');
    if (!persisted) {
      c.fragmentDefenseLevel.set(previousFragmentDefenseLevel);
      c.schedulerPhase.set(previousSchedulerPhase);
      return false;
    }
    const userId = this.auth.currentUserId();
    if (userId) {
      const completion: RoutineCompletionMutation = {
        completionId: crypto.randomUUID(),
        userId,
        routineId: target.id,
        dateKey: this.todayDateKey(),
      };
      this.cloudSync.enqueueRoutineCompletionSync(completion);
    }
    return persisted;
  }

  skipDailySlot(id: string): Promise<boolean> {
    const c = this.ctx();
    if (!c.dailySlots().some(slot => slot.id === id)) return Promise.resolve(false);
    const previousSlots = c.dailySlots();
    c.dailySlots.update(prev =>
      prev.map(slot =>
        slot.id === id
          ? { ...slot, todayCompletedCount: slot.maxDailyCount }
        : slot,
      ),
    );
    return this.persistSlotMutationOrRollback(c, previousSlots, 'skipDailySlot');
  }

  async removeDailySlot(id: string): Promise<boolean> {
    const c = this.ctx();
    const removed = c.dailySlots().find(slot => slot.id === id) ?? null;
    if (!removed) return Promise.resolve(false);
    const previousSlots = c.dailySlots();
    c.dailySlots.update(prev => prev.filter(slot => slot.id !== id));
    const persisted = await this.persistSlotMutationOrRollback(c, previousSlots, 'removeDailySlot');
    if (!persisted) {
      return false;
    }

    const userId = this.auth.currentUserId();
    if (userId && removed) {
      this.cloudSync.enqueueRoutineTaskSync(userId, {
        routineId: removed.id,
        title: removed.title,
        triggerCondition: 'any-blank-period',
        maxTimesPerDay: removed.maxDailyCount,
        isEnabled: false,
      });
    }
    return true;
  }

  private async persistSlotMutationOrRollback(
    c: ReturnType<DockDailySlotService['ctx']>,
    previousSlots: DailySlotEntry[],
    operation: string,
  ): Promise<boolean> {
    try {
      const persisted = await c.persistCurrentSnapshot();
      if (persisted) {
        return true;
      }
    } catch (error) {
      this.logger.warn(`${operation}: daily slot snapshot persistence failed`, { error });
    }

    c.dailySlots.set(previousSlots);
    return false;
  }

  async resetDailySlotsIfNeeded(): Promise<boolean> {
    const c = this.ctx();
    const today = this.todayDateKey();
    if (today === c.dailyResetDate()) return false;
    const previousResetDate = c.dailyResetDate();
    const previousSlots = c.dailySlots();
    // Mutating either signal would enqueue a full Focus snapshot against a potentially stale revision.
    if (previousSlots.length === 0) return false;

    c.dailyResetDate.set(today);
    c.dailySlots.update(prev => prev.map(slot => ({ ...slot, todayCompletedCount: 0 })));

    const persisted = await this.persistSlotMutationOrRollback(c, previousSlots, 'resetDailySlotsIfNeeded');
    if (!persisted) {
      c.dailyResetDate.set(previousResetDate);
      return false;
    }

    return true;
  }
}
