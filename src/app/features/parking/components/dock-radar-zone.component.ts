import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  Input,
  NgZone,
  AfterViewInit,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { PARKING_CONFIG } from '../../../../config/parking.config';
import { DockEntry, DockLane, RecommendationGroupType } from '../../../../models/parking-dock';
import { DockEngineService } from '../../../../services/dock-engine.service';
import { ProjectStore } from '../../../core/state/stores';
import {
  RadarLayoutItem,
  RadarAvoidRect,
  DEFAULT_RADAR_LAYOUT_CONFIG,
  layoutEntries,
  hashCode,
  rand,
} from '../utils/dock-radar-layout';
import { formatDockMinutes } from '../utils/dock-format';
import { isWaitingEntry, waitingDeadlineMs, waitingRemainingMs, layoutConstellation, constellationCapacity, type ConstellationPoint } from '../utils/dock-constellation-layout';
import { reconcileConstellationGroups, planExpiryPulses, type ExpiryTone } from '../utils/dock-constellation-groups';

interface RadarProjectMeta {
  name: string;
  color: string | null;
}

const RADAR_COMPACT_COMBO_VISIBLE_LIMIT = 2;
const RADAR_COMPACT_BACKUP_VISIBLE_LIMIT = 2;
const RADAR_VIEW_TRANSITION_MS = 240;

@Component({
  selector: 'app-dock-radar-zone',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [],
  styleUrls: ['./dock-desktop-layout.scss', './dock-radar-zone.component.scss', './dock-constellation.scss'],
  templateUrl: './dock-radar-zone.component.html',
})
export class DockRadarZoneComponent implements AfterViewInit, OnChanges, OnDestroy {
  private readonly engine = inject(DockEngineService);
  private readonly zone = inject(NgZone);
  private readonly projectStore = inject(ProjectStore);
  private readonly hostElement = inject<ElementRef<HTMLElement>>(ElementRef);
  @Input() isMobile = false;
  @Input() canMutate = true;
  @Input() interactive = true;
  @Input() activeView: 'text' | 'flow' = 'text';

  readonly comboRadius = PARKING_CONFIG.RADAR_STRONG_RADIUS;
  readonly backupRadius = PARKING_CONFIG.RADAR_WEAK_RADIUS;
  readonly comboLayoutRadius = computed(() => this.viewMode() === 'panorama' ? this.comboRadius * 1.28 : this.comboRadius);
  readonly backupLayoutRadius = computed(() => this.viewMode() === 'panorama' ? this.backupRadius * 1.18 : this.backupRadius);
  readonly comboOpacity = PARKING_CONFIG.RADAR_STRONG_OPACITY;
  readonly backupOpacity = PARKING_CONFIG.RADAR_WEAK_OPACITY;
  readonly floatDuration = `${PARKING_CONFIG.RADAR_FLOAT_DURATION_S}s`;
  readonly backupFloatDuration = `${PARKING_CONFIG.RADAR_FLOAT_DURATION_S + 0.8}s`;
  readonly viewTransition = `${RADAR_VIEW_TRANSITION_MS}ms`;
  readonly enableRadarFloat = PARKING_CONFIG.FOCUS_ENABLE_RADAR_FLOAT;
  readonly comboVisibleLimit = PARKING_CONFIG.RADAR_COMBO_VISIBLE_LIMIT;
  readonly backupVisibleLimit = PARKING_CONFIG.RADAR_BACKUP_VISIBLE_LIMIT;
  private readonly hoverExitLingerMs = PARKING_CONFIG.MOTION.radar.hoverMs;
  private readonly radarLayoutConfig = DEFAULT_RADAR_LAYOUT_CONFIG;

  private readonly highlightedIds = this.engine.highlightedIds;
  private readonly magnetSlidingIds = signal(new Set<string>());
  private readonly hoverFloatIds = signal(new Set<string>());
  private readonly focusFloatIds = signal(new Set<string>());
  private readonly overlayAvoidRects = signal<RadarAvoidRect[]>([]);
  private readonly knownTaskIds = signal(new Set<string>());
  private readonly enteringTaskIds = signal(new Set<string>());
  readonly promotionLockTaskId = signal<string | null>(null);
  /** 从主控台被淘汰回备选区的 taskId 集合（用于触发返回入场动画） */
  private readonly radarReturningIds = signal(new Set<string>());
  private readonly enteringTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly radarReturnTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private promotionTimer: ReturnType<typeof setTimeout> | null = null;
  private previewClickTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingClickId: string | null = null;
  private flight: HTMLElement | null = null;
  private flightAnimation: Animation | null = null;
  private flightRaf: number | null = null;
  private readonly returnFlights = new Map<HTMLElement,Animation>();
  private returnFlightRaf: number|null=null;
  private previousStatuses = new Map<string,DockEntry['status']>();
  private readonly waitDepartureEffect=effect(()=>{
    const entries=this.engine.orderedDockEntries();
    const departing=entries.find(entry=>entry.status==='suspended_waiting'&&this.previousStatuses.get(entry.taskId)==='focusing');
    this.previousStatuses=new Map(entries.map(entry=>[entry.taskId,entry.status]));
    if(departing&&this.engine.focusMode())untracked(()=>this.startReturnFlight(departing,'waiting'));
  });
  readonly earlyWaitUndo = signal<{taskId:string;wait:{waitMinutes:number;waitStartedAt:string;status:'suspended_waiting'|'wait_finished'};previousFocusId:string|null}|null>(null);
  readonly switchFailure = signal<string|null>(null);
  private earlyWaitUndoTimer: ReturnType<typeof setTimeout> | null = null;
  private selectionRevision=0;
  private readonly undoValidityEffect = effect(()=>{
    const undo=this.earlyWaitUndo();if(!undo)return;
    const current=this.engine.orderedDockEntries().find(item=>item.taskId===undo.taskId);
    if(!current||current.status!=='focusing'||current.waitStartedAt||current.waitMinutes)untracked(()=>this.clearEarlyWaitUndo());
  });
  private overlayAvoidRefreshRaf: number | null = null;

  // 监听淘汰信号：engine 淘汰卡片回备选区时短暂标记 returning 状态
  private readonly radarEvictEffect = effect(() => {
    const evictedId = this.engine.lastRadarEvictedTaskId();
    if (!evictedId) return;
    untracked(() => {
      this.radarReturningIds.update(prev => {
        const next = new Set(prev);
        next.add(evictedId);
        return next;
      });
      this.engine.lastRadarEvictedTaskId.set(null);
      const returned=this.engine.orderedDockEntries().find(entry=>entry.taskId===evictedId);
      if(returned && this.constellationActive())this.startReturnFlight(returned,'backup');
      // 入场动画结束后清除标记
      this.clearRadarReturnTimer(evictedId);
      const timer = setTimeout(() => {
        this.radarReturnTimers.delete(evictedId);
        this.radarReturningIds.update(prev => {
          const next = new Set(prev);
          next.delete(evictedId);
          return next;
        });
      }, PARKING_CONFIG.MOTION.radar.returnMs + PARKING_CONFIG.RADAR_RETURN_BUFFER_MS);
      this.radarReturnTimers.set(evictedId, timer);
    });
  });

  // 首次出现在当前雷达区的任务只播放一次 appear，索引变化不再重播。
  private readonly radarEnterEffect = effect(() => {
    const visibleTaskIds = [
      ...this.comboItems().map(item => item.entry.taskId),
      ...this.backupItems().map(item => item.entry.taskId),
    ];
    const knownTaskIds = this.knownTaskIds();
    const newTaskIds = visibleTaskIds.filter(taskId => !knownTaskIds.has(taskId));
    if (newTaskIds.length === 0) return;

    untracked(() => {
      this.knownTaskIds.update(prev => {
        const next = new Set(prev);
        newTaskIds.forEach(taskId => next.add(taskId));
        return next;
      });

      newTaskIds.forEach(taskId => {
        this.enteringTaskIds.update(prev => {
          const next = new Set(prev);
          next.add(taskId);
          return next;
        });
        this.scheduleEnteringCleanup(taskId);
      });
    });
  });
  private readonly previewValidityEffect = effect(() => {
    if (!this.previewTaskId() || this.previewEntry()) return;
    untracked(() => this.closeTaskPreview());
  });
  private readonly focusExitResetEffect = effect(() => {
    if (this.engine.focusMode()) return;
    untracked(() => {
      this.viewMode.set('compact');
      this.showComboOverflowPanel.set(false);
      this.showBackupOverflowPanel.set(false);
      if (this.mobileTaskDrawerOpen()) this.closeMobileTaskDrawer();
      this.closeTaskPreview(false);
      this.cancelPendingPreview();
      this.clearPromotionTimer();
      this.clearFlight();
      this.clearReturnFlights();
      this.selectionRevision++;
      this.clearEarlyWaitUndo();
      this.promotionLockTaskId.set(null);
      this.magnetSlidingIds.set(new Set());
    });
  });
  private readonly overlayAvoidEffect = effect(() => {
    this.engine.focusMode();
    this.engine.focusTransition();
    this.comboEntries();
    this.backupEntries();
    this.scheduleOverlayAvoidRectRefresh();
  });

  private readonly promotionCleanupEffect = effect(() => {
    const lockedTaskId = this.promotionLockTaskId();
    if (!lockedTaskId) return;
    if (this.isRadarTaskVisible(lockedTaskId)) return;
    untracked(() => {
      this.clearPromotionTimer();
      this.magnetSlidingIds.update(prev => {
        if (!prev.has(lockedTaskId)) return prev;
        const next = new Set(prev);
        next.delete(lockedTaskId);
        return next;
      });
      if (this.promotionLockTaskId() === lockedTaskId) {
        this.promotionLockTaskId.set(null);
      }
    });
  });

  private readonly hoverExitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // M-11 fix: focus float 使用独立 timer map，避免与 hover 交叉取消
  private readonly focusExitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly showComboOverflowPanel = signal(false);
  readonly showBackupOverflowPanel = signal(false);
  readonly viewMode = signal<'compact' | 'panorama'>('compact');
  readonly previewTaskId = signal<string | null>(null);
  readonly previewSource = signal<'radar-node' | 'overflow-stack' | 'mobile-rail' | 'task-drawer'>('radar-node');
  readonly mobileTaskDrawerOpen = signal(false);
  readonly mobileDrawerExpanded = signal(false);
  readonly mobileDrawerDragging = signal(false);
  readonly mobileDrawerDragHeightPx = signal<number | null>(null);
  readonly announcement = signal('');
  private previewTriggerElement: HTMLElement | null = null;
  private mobileDrawerTriggerElement: HTMLElement | null = null;
  private mobileDrawerFocusRaf: number | null = null;
  private mobileDrawerDragPointerId: number | null = null;
  private mobileDrawerDragStartY = 0;
  private mobileDrawerDragStartHeight = 0;
  private mobileDrawerDragCurrentY = 0;
  private mobileDrawerDragStartedExpanded = false;
  private mobileDrawerOriginalParent: Node | null = null;
  private mobileDrawerOriginalNextSibling: Node | null = null;
  private mobileBackdropOriginalParent: Node | null = null;
  private mobileBackdropOriginalNextSibling: Node | null = null;
  private previousBodyOverflow: string | null = null;
  private mobileRailOriginalParent: Node | null = null;
  private mobileRailOriginalNextSibling: Node | null = null;
  private mobileRailPortalRaf: number | null = null;
  private radarControlsOriginalParent: Node | null = null;
  private radarControlsOriginalNextSibling: Node | null = null;
  private radarControlsPortalRaf: number | null = null;
  readonly groupOrder: RecommendationGroupType[] = [
    'homologous-advancement',
    'cognitive-downgrade',
    'asynchronous-boot',
  ];
  readonly activeGroupIndex = signal(0);

  readonly pendingEntryGroupByTaskId = computed(() =>
    new Map(this.engine.pendingDecisionEntries().map(entry => [entry.taskId, entry.group])),
  );
  readonly groupSwitchEnabled = computed(() => this.pendingEntryGroupByTaskId().size > 0);
  readonly activeGroup = computed<RecommendationGroupType>(() =>
    this.groupOrder[this.activeGroupIndex()] ?? 'homologous-advancement',
  );
  readonly activeGroupLabel = computed(() => {
    const group = this.activeGroup();
    if (group === 'homologous-advancement') return '同源推进';
    if (group === 'cognitive-downgrade') return '认知降低';
    return '异步并发';
  });

  readonly projectMetaById = computed(() => {
    const map = new Map<string, RadarProjectMeta>();
    for (const project of this.projectStore.projects()) {
      map.set(project.id, {
        name: project.name || '未命名项目',
        color: this.readProjectColor(project),
      });
    }
    return map;
  });

  readonly comboEntries = computed(() => this.engine.comboSelectEntries());
  private readonly starViewport = signal({width: typeof window === 'undefined' ? 1440 : window.innerWidth, height: typeof window === 'undefined' ? 900 : window.innerHeight});
  private readonly starNow = signal(Date.now());
  private readonly starClockEffect = effect(() => { this.engine.tick(); this.starNow.set(Date.now()); });
  private readonly starSecondClock = effect(onCleanup => {
    if (this.starViewport().width < 980) return;
    const timer = this.zone.runOutsideAngular(() => setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') this.zone.run(() => this.starNow.set(Date.now()));
    },1000));
    onCleanup(() => clearInterval(timer));
  });
  readonly constellationActive = computed(() => this.starViewport().width >= 980 && !this.isMobile);
  readonly waitingStars = computed(() => this.engine.orderedDockEntries().filter(entry => isWaitingEntry(entry)).sort((a,b) => {
    // Absolute deadlines retain ordering without reading the clock every second.
    const difference = (waitingDeadlineMs(a) ?? Infinity) - (waitingDeadlineMs(b) ?? Infinity);
    return (Number.isNaN(difference) ? 0 : difference) || a.dockedOrder-b.dockedOrder || a.taskId.localeCompare(b.taskId);
  }));
  readonly backupStars = computed(() => {
    const consoleIds = new Set(this.engine.consoleVisibleEntries().filter(entry=>!isWaitingEntry(entry)).map(entry=>entry.taskId));
    return this.engine.orderedDockEntries().filter(entry => !consoleIds.has(entry.taskId) && !entry.isMain && entry.status !== 'focusing' && entry.status !== 'completed' && !isWaitingEntry(entry));
  });
  readonly starLimit = computed(() => constellationCapacity(this.starViewport()));
  readonly waitingPage = signal(0);
  readonly backupPage = signal(0);
  private readonly groupEpoch = signal(0);
  private waitingGroupsCache: string[][] = [];
  private backupGroupsCache: string[][] = [];
  private waitingPageAnchor: string[] = [];
  private backupPageAnchor: string[] = [];
  readonly waitingGroups = computed(() => {
    this.groupEpoch();
    const groups=reconcileConstellationGroups(this.waitingStars(),this.starLimit(),this.waitingGroupsCache);
    return this.waitingGroupsCache=groups;
  });
  readonly backupGroups = computed(() => {
    this.groupEpoch();
    const groups=reconcileConstellationGroups(this.backupStars(),this.starLimit(),this.backupGroupsCache);
    return this.backupGroupsCache=groups;
  });
  private readonly focusGroupResetEffect=effect(()=>{
    if(!this.engine.focusMode())return;
    untracked(()=>{
      this.waitingGroupsCache=[];this.backupGroupsCache=[];
      this.waitingPageAnchor=[];this.backupPageAnchor=[];
      this.waitingPage.set(0);this.backupPage.set(0);
      this.groupEpoch.update(value=>value+1);
      this.expiryNotified.clear();
    });
  });
  private readonly pageBoundsEffect = effect(()=>{
    const waiting=this.waitingGroups();const backup=this.backupGroups();
    untracked(()=>{
      const wi=waiting.findIndex(group=>group.some(id=>this.waitingPageAnchor.includes(id)));
      const bi=backup.findIndex(group=>group.some(id=>this.backupPageAnchor.includes(id)));
      this.waitingPage.update(page=>wi>=0?wi:Math.max(0,Math.min(page,waiting.length-1)));
      this.backupPage.update(page=>bi>=0?bi:Math.max(0,Math.min(page,backup.length-1)));
      this.waitingPageAnchor=waiting[this.waitingPage()] ?? [];
      this.backupPageAnchor=backup[this.backupPage()] ?? [];
    });
  });
  readonly visibleWaitingStars = computed(() => {
    const ids = new Set(this.waitingGroups()[Math.min(this.waitingPage(),Math.max(0,this.waitingGroups().length-1))] ?? []);
    return this.waitingStars().filter(entry=>ids.has(entry.taskId));
  });
  readonly visibleBackupStars = computed(() => {
    const ids = new Set(this.backupGroups()[Math.min(this.backupPage(),Math.max(0,this.backupGroups().length-1))] ?? []);
    return this.backupStars().filter(entry=>ids.has(entry.taskId));
  });
  private previousWaitingStars: ConstellationPoint[] = [];
  private previousBackupStars: ConstellationPoint[] = [];
  readonly waitingStarPoints = computed(() => this.previousWaitingStars = layoutConstellation(this.visibleWaitingStars(),'waiting',this.starViewport(),this.starNow(),this.previousWaitingStars));
  readonly backupStarPoints = computed(() => this.previousBackupStars = layoutConstellation(this.visibleBackupStars(),'backup',this.starViewport(),0,this.previousBackupStars));
  readonly waitingStarOverflow = computed(() => this.waitingStars().slice(this.starLimit()));
  readonly backupStarOverflow = computed(() => this.backupStars().slice(this.starLimit()));
  readonly expiryPulses = signal<ReadonlyMap<string,ExpiryTone>>(new Map());
  readonly waitingPageNotice = signal(false);
  private expiryNotified = new Set<string>();
  private expiryDeadlines = new Map<string,number|null>();
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly expiryEffect = effect(() => {
    const now = this.starNow();
    const entries = this.waitingStars();
    if(!this.engine.focusMode() || typeof document === 'undefined' || document.hidden) return;
    const activeIds=new Set(entries.map(entry=>entry.taskId));
    for(const id of this.expiryDeadlines.keys())if(!activeIds.has(id)){this.expiryDeadlines.delete(id);this.expiryNotified.delete(id);}
    for(const entry of entries){
      const deadline=waitingDeadlineMs(entry);
      if(this.expiryDeadlines.get(entry.taskId)!==deadline)this.expiryNotified.delete(entry.taskId);
      this.expiryDeadlines.set(entry.taskId,deadline);
    }
    const pulses = planExpiryPulses(entries,now,this.expiryNotified);
    if(!pulses.length) return;
    untracked(()=>{
      const visible = new Set(this.visibleWaitingStars().map(entry=>entry.taskId));
      pulses.forEach(pulse=>this.expiryNotified.add(pulse.taskId));
      this.expiryPulses.set(new Map(pulses.map(pulse=>[pulse.taskId,pulse.tone])));
      this.waitingPageNotice.set(pulses.some(pulse=>!visible.has(pulse.taskId)));
      this.announcement.set(pulses.length===1?'一项等待已结束':`${pulses.length} 项等待已结束`);
      if(this.expiryTimer!==null)clearTimeout(this.expiryTimer);
      this.expiryTimer=setTimeout(()=>{this.expiryTimer=null;this.expiryPulses.set(new Map());this.waitingPageNotice.set(false);},1100);
    });
  });
  readonly constellationLinks = computed(() => {
    const selected = this.previewTaskId();
    const pulsing = this.expiryPulses();
    const sides = [this.waitingStarPoints(),this.backupStarPoints()];
    return sides.flatMap(points=>{
      const active=points.filter(point=>pulsing.has(point.entry.taskId));
      const source=points.find(point=>point.entry.taskId===selected);
      const related=source ? [source,...points.filter(point=>point!==source).sort((a,b)=>Math.hypot(a.x-source.x,a.y-source.y)-Math.hypot(b.x-source.x,b.y-source.y)).slice(0,2)] : active;
      return related.slice(1).map((point,index)=>({x1:related[index].x,y1:related[index].y,x2:point.x,y2:point.y}));
    });
  });
  changeStarPage(side:'waiting'|'backup',delta:number):void {
    this.cancelPendingPreview();this.closeTaskPreview(false);
    const page=side==='waiting'?this.waitingPage:this.backupPage;
    const count=(side==='waiting'?this.waitingGroups():this.backupGroups()).length;
    page.set(Math.max(0,Math.min(count-1,page()+delta)));
    if(side==='waiting')this.waitingPageAnchor=this.waitingGroups()[page()] ?? [];
    else this.backupPageAnchor=this.backupGroups()[page()] ?? [];
    if(side==='waiting')this.waitingPageNotice.set(false);
  }
  starTime(entry: DockEntry): string {
    if (!isWaitingEntry(entry)) return entry.expectedMinutes ? this.formatTime(entry.expectedMinutes) : '待命';
    const remaining = waitingRemainingMs(entry,this.starNow());
    if (remaining === null) return '时间待确认';
    if (remaining === 0) return '等待结束';
    const seconds = Math.ceil(remaining / 1000);
    const minutes = Math.floor(seconds / 60);
    return seconds < 3600 ? `${minutes}:${String(seconds % 60).padStart(2,'0')}`
      : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2,'0')}:${String(seconds % 60).padStart(2,'0')}`;
  }
  isWaiting(entry: DockEntry): boolean { return isWaitingEntry(entry); }
  waitingNotReady(entry: DockEntry): boolean {
    const remaining = waitingRemainingMs(entry,this.starNow());
    // Unknown deadlines stay manual-only: never auto-promote, but let the user recover.
    return isWaitingEntry(entry) && remaining !== null && remaining > 0;
  }
  readonly backupEntries = computed(() => this.engine.backupEntries());
  readonly orderedComboEntries = computed(() => this.orderActionableEntries(this.comboEntries()));
  readonly orderedBackupEntries = computed(() => this.orderActionableEntries(this.backupEntries()));
  readonly comboVisibleCount = computed(() => this.viewMode() === 'compact'
    ? RADAR_COMPACT_COMBO_VISIBLE_LIMIT
    : this.comboVisibleLimit);
  readonly backupVisibleCount = computed(() => this.viewMode() === 'compact'
    ? RADAR_COMPACT_BACKUP_VISIBLE_LIMIT
    : this.backupVisibleLimit);
  readonly visibleComboEntries = computed(() => this.orderedComboEntries().slice(0, this.comboVisibleCount()));
  readonly visibleBackupEntries = computed(() => this.orderedBackupEntries().slice(0, this.backupVisibleCount()));
  readonly mobileCandidateEntries = computed(() => this.orderedComboEntries().slice(0, RADAR_COMPACT_COMBO_VISIBLE_LIMIT));
  readonly mobileVisibleTaskCount = computed(() => this.mobileCandidateEntries().length);
  readonly comboOverflowEntries = computed(() =>
    this.orderedComboEntries().slice(this.comboVisibleCount()),
  );
  readonly backupOverflowEntries = computed(() =>
    this.orderedBackupEntries().slice(this.backupVisibleCount()),
  );
  readonly comboOverflowCount = computed(() => this.comboOverflowEntries().length);
  readonly backupOverflowCount = computed(() => this.backupOverflowEntries().length);
  readonly previewEntry = computed(() => {
    const taskId = this.previewTaskId();
    if (!taskId) return null;
    return this.engine.orderedDockEntries().find(entry => entry.taskId === taskId)
      ?? this.comboEntries().find(entry => entry.taskId === taskId)
      ?? this.backupEntries().find(entry => entry.taskId === taskId)
      ?? null;
  });

  readonly comboItems = computed(() =>
    this.layoutRadarEntries(
      this.visibleComboEntries(),
      'combo-select',
      this.comboLayoutRadius(),
      this.comboLayoutRadius() * 0.84,
    ),
  );

  readonly backupItems = computed(() =>
    this.layoutRadarEntries(
      this.visibleBackupEntries(),
      'backup',
      this.backupLayoutRadius(),
      this.backupLayoutRadius() * 0.92,
    ),
  );

  ngOnDestroy(): void {
    this.clearEarlyWaitUndo();
    if(this.expiryTimer!==null)clearTimeout(this.expiryTimer);
    this.cancelPendingPreview();
    this.clearFlight();
    this.clearReturnFlights();
    if (this.promotionTimer !== null) {
      clearTimeout(this.promotionTimer);
      this.promotionTimer = null;
    }
    for (const timer of this.hoverExitTimers.values()) {
      clearTimeout(timer);
    }
    this.hoverExitTimers.clear();
    for (const timer of this.focusExitTimers.values()) {
      clearTimeout(timer);
    }
    this.focusExitTimers.clear();
    for (const timer of this.enteringTimers.values()) {
      clearTimeout(timer);
    }
    this.enteringTimers.clear();
    for (const timer of this.radarReturnTimers.values()) {
      clearTimeout(timer);
    }
    this.radarReturnTimers.clear();
    if (this.overlayAvoidRefreshRaf !== null) {
      cancelAnimationFrame(this.overlayAvoidRefreshRaf);
      this.overlayAvoidRefreshRaf = null;
    }
    this.cancelMobileDrawerFocusRaf();
    this.restoreMobileDrawerFromBody();
    this.cancelMobileRailPortalRaf();
    this.restoreMobileRailFromBody();
    this.cancelRadarControlsPortalRaf();
    this.restoreRadarControlsFromBody();
  }

  ngAfterViewInit(): void {
    if (this.isMobile) this.scheduleMobileRailPortal();
    else this.scheduleRadarControlsPortal();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['interactive'] && !this.interactive) {
      this.showComboOverflowPanel.set(false);
      this.showBackupOverflowPanel.set(false);
      if (this.mobileTaskDrawerOpen()) this.closeMobileTaskDrawer();
      this.closeTaskPreview(false);
    }
    if (changes['isMobile']) {
      if (this.isMobile) {
        this.cancelRadarControlsPortalRaf();
        this.restoreRadarControlsFromBody();
        this.scheduleMobileRailPortal();
        if (this.previewTaskId()) {
          this.mobileTaskDrawerOpen.set(true);
          this.mobileDrawerTriggerElement ??= this.previewTriggerElement;
          this.scheduleMobileDrawerFocus();
        }
      }
      else {
        if (this.mobileTaskDrawerOpen()) this.closeMobileTaskDrawer();
        this.cancelMobileRailPortalRaf();
        this.restoreMobileRailFromBody();
        this.scheduleRadarControlsPortal();
      }
    }
    if (!this.isMobile || this.activeView !== 'flow') return;
    this.viewMode.set('compact');
    this.showComboOverflowPanel.set(false);
    this.showBackupOverflowPanel.set(false);
    if (this.mobileTaskDrawerOpen()) this.closeMobileTaskDrawer();
    this.announcement.set('Flow 视图已打开，候选任务轨道仍可使用。');
  }

  @HostListener('window:resize')
  onViewportResize(): void {
    this.cancelPendingPreview();this.clearFlight();this.clearReturnFlights();
    this.starViewport.set({width:window.innerWidth,height:window.innerHeight});
    this.scheduleOverlayAvoidRectRefresh();
  }

  @HostListener('window:pointerup')
  onGlobalPointerUp(): void {
    this.scheduleOverlayAvoidRectRefresh();
  }

  getFloatDelay(taskId: string, lane: DockLane): string {
    const duration = lane === 'combo-select'
      ? PARKING_CONFIG.RADAR_FLOAT_DURATION_S
      : PARKING_CONFIG.RADAR_FLOAT_DURATION_S + 0.8;
    const phase = 0.2 + rand(hashCode(`${taskId}:${lane}:phase`)) * 0.72;
    return `${-(duration * phase).toFixed(2)}s`;
  }

  isHighlighted(taskId: string): boolean {
    return this.highlightedIds().has(taskId);
  }

  isRadarReturning(taskId: string): boolean {
    return this.radarReturningIds().has(taskId);
  }

  isMagnetSliding(taskId: string): boolean {
    return this.magnetSlidingIds().has(taskId);
  }

  isEntering(taskId: string): boolean {
    return !this.isRadarReturning(taskId) && this.enteringTaskIds().has(taskId);
  }

  shouldAnimate(taskId: string): boolean {
    if (this.isMagnetSliding(taskId)) return false;
    return this.enableRadarFloat
      || this.isHighlighted(taskId)
      || this.hoverFloatIds().has(taskId)
      || this.focusFloatIds().has(taskId);
  }

  /** Backward-compatible alias for existing tests/callers. */
  onRadarItemInteract(taskId: string): void {
    this.onRadarItemEnter(taskId);
  }

  onRadarItemEnter(taskId: string): void {
    this.clearHoverExitTimer(taskId);
    this.hoverFloatIds.update(prev => {
      if (prev.has(taskId)) return prev;
      const next = new Set(prev);
      next.add(taskId);
      return next;
    });
  }

  onRadarItemLeave(taskId: string): void {
    this.scheduleHoverFloatRemoval(taskId);
  }

  onRadarItemFocus(taskId: string): void {
    this.clearHoverExitTimer(taskId);
    this.clearFocusExitTimer(taskId);
    this.focusFloatIds.update(prev => {
      if (prev.has(taskId)) return prev;
      const next = new Set(prev);
      next.add(taskId);
      return next;
    });
  }

  onRadarItemBlur(taskId: string): void {
    this.scheduleFocusFloatRemoval(taskId);
  }

  onRadarItemClick(event: MouseEvent, taskId: string): void {
    event.stopPropagation();
    const trigger = event.currentTarget as HTMLElement;
    if (this.isMobile || event.detail === 0) {
      this.openTaskPreview(taskId, 'radar-node', trigger);
      return;
    }
    if (event.detail >= 2 || this.pendingClickId === taskId) {
      this.cancelPendingPreview();
      this.closeTaskPreview(false);
      this.promoteToConsole(taskId);
      return;
    }
    this.cancelPendingPreview();
    this.pendingClickId = taskId;
    this.previewClickTimer = setTimeout(() => {
      this.previewClickTimer = null;
      this.pendingClickId = null;
      if (trigger?.isConnected) this.openTaskPreview(taskId, 'radar-node', trigger);
    },250);
  }

  private cancelPendingPreview(): void {
    if (this.previewClickTimer !== null) clearTimeout(this.previewClickTimer);
    this.previewClickTimer = null;
    this.pendingClickId = null;
  }

  onOverflowEntryClick(event: MouseEvent, taskId: string): void {
    event.stopPropagation();
    const lane = (this.constellationActive() ? this.waitingStarOverflow() : this.comboOverflowEntries()).some(entry => entry.taskId === taskId) ? 'combo' : 'backup';
    const trigger = this.hostElement.nativeElement.querySelector<HTMLElement>(
      `[data-testid="dock-v3-radar-${lane}-overflow-trigger"]`,
    );
    this.openTaskPreview(taskId, 'overflow-stack', trigger);
  }

  setViewMode(mode: 'compact' | 'panorama'): void {
    if (!this.canPresent()) return;
    this.viewMode.set(mode);
    this.showComboOverflowPanel.set(false);
    this.showBackupOverflowPanel.set(false);
    this.closeTaskPreview(false);
  }

  selectGroup(group: RecommendationGroupType): void {
    if (!this.groupSwitchEnabled()) return;
    const index = this.groupOrder.indexOf(group);
    if (index >= 0) this.activeGroupIndex.set(index);
  }

  openTaskPreview(
    taskId: string,
    source: 'radar-node' | 'overflow-stack' | 'mobile-rail' | 'task-drawer' = 'radar-node',
    trigger: HTMLElement | null = null,
  ): void {
    if (!this.canPresent() || !this.isRadarTaskVisible(taskId)) return;
    this.previewTaskId.set(taskId);
    this.previewSource.set(source);
    this.previewTriggerElement = trigger ?? null;
    this.showComboOverflowPanel.set(false);
    this.showBackupOverflowPanel.set(false);
    if (this.isMobile) {
      const wasClosed = !this.mobileTaskDrawerOpen();
      this.mobileDrawerTriggerElement ??= trigger ?? null;
      this.mobileTaskDrawerOpen.set(true);
      if (wasClosed) {
        this.scheduleMobileDrawerFocus();
      }
    }
  }

  confirmPreviewPromotion(): void {
    const taskId = this.previewTaskId();
    const entry = this.previewEntry();
    if (!taskId || !entry || !this.canInteract()) return;
    if (this.isMobile && this.mobileTaskDrawerOpen()) {
      this.closeMobileTaskDrawer();
    } else {
      this.closeTaskPreview(false);
    }
    this.promoteToConsole(taskId);
  }

  previewPromotionLabel(entry: DockEntry, pending = false): string {
    if (this.waitingNotReady(entry)) return '提前开始';
    if (this.constellationActive()) return pending ? '正在切换…' : isWaitingEntry(entry) ? '恢复处理' : '切换到此任务';
    if (isWaitingEntry(entry)) return pending ? '正在恢复…' : '恢复到 Focus 任务列';
    if (this.engine.focusMode()) {
      if (entry.lane === 'combo-select') return pending ? '正在加入…' : '加入 Focus 任务列';
      return pending ? '正在恢复…' : '恢复到 Focus 任务列';
    }
    if (entry.lane === 'combo-select') return pending ? '正在切换…' : '设为当前任务';
    return pending ? '正在恢复…' : '恢复为当前任务';
  }

  togglePreviewLoad(): void {
    this.clearEarlyWaitUndo();
    const entry = this.previewEntry();
    if (!entry || !this.canInteract()) return;
    this.engine.toggleLoad(entry.taskId, entry.load === 'low' ? 'up' : 'down');
  }

  commitPreviewMinutes(kind: 'expected' | 'wait', event: Event): void {
    this.clearEarlyWaitUndo();
    const entry = this.previewEntry();
    if (!(event.target instanceof HTMLInputElement)) return;
    const value = event.target.value;
    const minutes = value.trim() ? Number(value) : null;
    if (!entry || !this.canInteract() || (minutes !== null && (!Number.isFinite(minutes) || minutes < 0))) return;
    const safeMinutes = minutes === null ? null : Math.floor(minutes);
    const save = kind === 'expected'
      ? this.engine.setExpectedTime(entry.taskId, safeMinutes)
      : this.engine.setWaitTime(entry.taskId, safeMinutes);
    void save.then(saved => {
      this.announcement.set(saved ? '规划时间已更新' : '规划时间未保存，请重试');
    });
  }

  openMobileTaskDrawer(event: MouseEvent): void {
    if (!this.canPresent()) return;
    this.mobileDrawerTriggerElement = event.currentTarget as HTMLElement;
    this.mobileDrawerExpanded.set(false);
    this.mobileDrawerDragHeightPx.set(null);
    this.mobileTaskDrawerOpen.set(true);
    this.scheduleMobileDrawerFocus();
  }

  closeMobileTaskDrawer(): void {
    this.cancelMobileDrawerFocusRaf();
    this.restoreMobileDrawerFromBody();
    const restoreTarget = this.mobileDrawerTriggerElement ?? this.previewTriggerElement;
    this.mobileTaskDrawerOpen.set(false);
    this.mobileDrawerExpanded.set(false);
    this.mobileDrawerDragging.set(false);
    this.mobileDrawerDragHeightPx.set(null);
    this.mobileDrawerDragPointerId = null;
    this.closeTaskPreview(false);
    if (restoreTarget?.isConnected) restoreTarget.focus();
    this.mobileDrawerTriggerElement = null;
  }

  onMobileDrawerKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (this.previewTaskId()) this.closeTaskPreview(false);
      else this.closeMobileTaskDrawer();
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = Array.from(document.querySelectorAll<HTMLElement>(
      '[data-testid="dock-v3-mobile-task-drawer"] button:not([disabled]), [data-testid="dock-v3-mobile-task-drawer"] [tabindex="0"]',
    )).filter(control => control.getClientRects().length > 0);
    if (controls.length === 0) return;
    const first = controls[0]!;
    const last = controls[controls.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  onMobileDrawerHandlePointerDown(event: PointerEvent): void {
    if (!this.mobileTaskDrawerOpen() || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const handle = event.currentTarget as HTMLElement;
    const drawer = handle.closest<HTMLElement>('[data-testid="dock-v3-mobile-task-drawer"]');
    if (!drawer) return;
    event.preventDefault();
    handle.setPointerCapture?.(event.pointerId);
    this.mobileDrawerDragPointerId = event.pointerId;
    this.mobileDrawerDragStartY = event.clientY;
    this.mobileDrawerDragCurrentY = event.clientY;
    this.mobileDrawerDragStartHeight = drawer.getBoundingClientRect().height;
    this.mobileDrawerDragStartedExpanded = this.mobileDrawerExpanded();
    this.mobileDrawerDragHeightPx.set(this.mobileDrawerDragStartHeight);
    this.mobileDrawerDragging.set(true);
  }

  onMobileDrawerHandlePointerMove(event: PointerEvent): void {
    if (event.pointerId !== this.mobileDrawerDragPointerId) return;
    this.mobileDrawerDragCurrentY = event.clientY;
    const viewportHeight = window.innerHeight;
    const deltaY = event.clientY - this.mobileDrawerDragStartY;
    const nextHeight = Math.min(viewportHeight * 0.9, Math.max(viewportHeight * 0.4, this.mobileDrawerDragStartHeight - deltaY));
    this.mobileDrawerDragHeightPx.set(nextHeight);
  }

  onMobileDrawerHandlePointerUp(event: PointerEvent): void {
    this.finishMobileDrawerHandleDrag(event);
  }

  onMobileDrawerHandlePointerCancel(event: PointerEvent): void {
    this.finishMobileDrawerHandleDrag(event);
  }

  onMobileDrawerHandleKeydown(event: KeyboardEvent): void {
    if (event.key === 'ArrowUp' || event.key === 'Home') {
      event.preventDefault();
      this.mobileDrawerExpanded.set(true);
    } else if (event.key === 'ArrowDown' || event.key === 'End') {
      event.preventDefault();
      this.mobileDrawerExpanded.set(false);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.mobileDrawerExpanded.update(expanded => !expanded);
    }
  }

  private finishMobileDrawerHandleDrag(event: PointerEvent): void {
    if (event.pointerId !== this.mobileDrawerDragPointerId) return;
    const handle = event.currentTarget as HTMLElement;
    handle.releasePointerCapture?.(event.pointerId);
    const deltaY = this.mobileDrawerDragCurrentY - this.mobileDrawerDragStartY;
    const draggedHeight = this.mobileDrawerDragHeightPx() ?? this.mobileDrawerDragStartHeight;
    this.mobileDrawerDragging.set(false);
    this.mobileDrawerDragPointerId = null;
    this.mobileDrawerDragHeightPx.set(null);
    if (this.mobileDrawerDragStartedExpanded && deltaY > 48) {
      this.mobileDrawerExpanded.set(false);
      return;
    }
    if (!this.mobileDrawerDragStartedExpanded && deltaY > window.innerHeight * 0.16) {
      this.closeMobileTaskDrawer();
      return;
    }
    const compactHeight = window.innerHeight * (this.previewEntry() ? 0.52 : 0.64);
    this.mobileDrawerExpanded.set(draggedHeight > compactHeight + 54);
  }

  @HostListener('document:keydown.escape', ['$event'])
  onDocumentEscape(event: KeyboardEvent): void {
    if (this.mobileTaskDrawerOpen()) return;
    if (this.previewTaskId()) {
      event.preventDefault();
      event.stopPropagation();
      this.closeTaskPreview();
      return;
    }
    const lane = this.showComboOverflowPanel() ? 'combo' : this.showBackupOverflowPanel() ? 'backup' : null;
    if (!lane) return;
    event.preventDefault();
    event.stopPropagation();
    this.showComboOverflowPanel.set(false);
    this.showBackupOverflowPanel.set(false);
    this.hostElement.nativeElement.querySelector<HTMLElement>(`[data-testid="dock-v3-radar-${lane}-overflow-trigger"]`)?.focus();
  }

  @HostListener('document:pointerdown', ['$event'])
  onOverflowOutsidePointerDown(event: PointerEvent): void {
    if (!(event.target instanceof Element)) return;
    const target = event.target;
    if(event.button===0 && !target.closest('.radar-task, .constellation-star, .radar-stack')) this.cancelPendingPreview();
    if (event.button === 0 && event.isPrimary !== false && this.previewTaskId() && !this.isMobile && !this.mobileTaskDrawerOpen()
      && !target.closest('[data-testid="dock-v3-task-preview"], .radar-task, .constellation-star, .radar-stack, button, a, input, textarea, select, label, summary, [role="button"], [contenteditable="true"]')) {
      // Dismiss without returning focus to the star or interrupting the blank-area action.
      this.closeTaskPreview(false);
    }
    if (target.closest('.radar-stack')) return;
    this.showComboOverflowPanel.set(false);
    this.showBackupOverflowPanel.set(false);
  }

  closeTaskPreview(restoreFocus = true): void {
    this.cancelPendingPreview();
    const taskId = this.previewTaskId();
    this.previewTaskId.set(null);
    if (restoreFocus && !this.isMobile && this.previewTriggerElement?.isConnected) {
      this.previewTriggerElement.focus();
    } else if (!restoreFocus && this.isMobile && this.mobileTaskDrawerOpen() && taskId) {
      queueMicrotask(() => this.focusMobileTaskRow(taskId));
    }
    this.previewTriggerElement = null;
  }

  onComboOverflowTriggerClick(event: MouseEvent): void {
    event.stopPropagation();
    this.toggleComboOverflowPanel();
  }

  onBackupOverflowTriggerClick(event: MouseEvent): void {
    event.stopPropagation();
    this.toggleBackupOverflowPanel();
  }

  toggleComboOverflowPanel(): void {
    if (!this.canInteract()) return;
    if ((this.constellationActive() ? this.waitingStarOverflow().length : this.comboOverflowCount()) <= 0) {
      this.showComboOverflowPanel.set(false);
      return;
    }
    this.showComboOverflowPanel.update(prev => !prev);
    if (this.showComboOverflowPanel()) {
      this.showBackupOverflowPanel.set(false);
    }
  }

  toggleBackupOverflowPanel(): void {
    if (!this.canInteract()) return;
    if ((this.constellationActive() ? this.backupStarOverflow().length : this.backupOverflowCount()) <= 0) {
      this.showBackupOverflowPanel.set(false);
      return;
    }
    this.showBackupOverflowPanel.update(prev => !prev);
    if (this.showBackupOverflowPanel()) {
      this.showComboOverflowPanel.set(false);
    }
  }

  promoteToConsole(taskId: string): void {
    const entry=this.engine.orderedDockEntries().find(item=>item.taskId===taskId);
    if (!this.canInteract() || !entry || entry.status==='completed' || !this.isRadarTaskVisible(taskId)) return;
    this.cancelPendingPreview();
    this.clearEarlyWaitUndo();
    this.switchFailure.set(null);
    const revision=++this.selectionRevision;
    const previousFocusId=this.engine.orderedDockEntries().find(item=>item.status==='focusing')?.taskId ?? null;
    const earlyWait=isWaitingEntry(entry)&&waitingRemainingMs(entry,Date.now())! > 0 && entry.waitMinutes && entry.waitStartedAt
      ? {taskId,wait:{waitMinutes:entry.waitMinutes,waitStartedAt:entry.waitStartedAt,status:entry.status as 'suspended_waiting'|'wait_finished'},previousFocusId} : null;
    const source = Array.from(this.hostElement.nativeElement.querySelectorAll<HTMLElement>('.constellation-star, .radar-task'))
      .find(node => node.dataset['taskId'] === taskId);
    this.startFlight(source ?? null);
    this.showComboOverflowPanel.set(false);
    this.showBackupOverflowPanel.set(false);
    this.promotionLockTaskId.set(taskId);
    this.magnetSlidingIds.update(prev => {
      const next = new Set(prev);
      next.add(taskId);
      return next;
    });
    this.clearPromotionTimer();
    try {
      if (this.engine.focusMode()) {
        void this.engine.switchToTask(taskId).then(saved=>{
          if(revision!==this.selectionRevision || saved)return;
          this.clearFlight();this.clearEarlyWaitUndo();
          this.switchFailure.set(taskId);
          this.announcement.set('未能切换，请重试');
        }).catch(()=>{
          if(revision!==this.selectionRevision)return;
          this.clearFlight();this.clearEarlyWaitUndo();this.announcement.set('未能切换，请重试');
          this.switchFailure.set(taskId);
        });
      } else {
        this.engine.setMainTask(taskId);
      }
      this.announcement.set(this.engine.focusMode() ? '已开始所选任务' : '已设为主任务');
      if(earlyWait){this.earlyWaitUndo.set(earlyWait);this.earlyWaitUndoTimer=setTimeout(()=>this.clearEarlyWaitUndo(),5000);}
    } catch {
      this.clearFlight();
      this.switchFailure.set(taskId);
      this.announcement.set('未能切换，请重试');
    }
    this.promotionLockTaskId.set(null);
    this.magnetSlidingIds.set(new Set());
  }

  private clearEarlyWaitUndo():void {
    if(this.earlyWaitUndoTimer!==null)clearTimeout(this.earlyWaitUndoTimer);
    this.earlyWaitUndoTimer=null;this.earlyWaitUndo.set(null);
  }

  async undoEarlyWait():Promise<void> {
    const undo=this.earlyWaitUndo();if(!undo||!this.canInteract())return;
    this.clearEarlyWaitUndo();this.clearFlight();
    const restored=await this.engine.restoreRadarWait(undo.taskId,undo.wait,undo.previousFocusId);
    this.announcement.set(restored?'已恢复原来的等待':'任务已变化，无法撤回');
  }
  retrySwitch():void { const taskId=this.switchFailure();if(taskId)this.promoteToConsole(taskId); }

  private startFlight(source: HTMLElement | null): void {
    const previous = this.flight?.getBoundingClientRect();
    this.clearFlight();
    if (!source || typeof matchMedia === 'undefined' || matchMedia('(prefers-reduced-motion: reduce)').matches || typeof source.animate !== 'function') return;
    const from = previous ?? source.getBoundingClientRect();
    const ghost = document.createElement('div');
    ghost.className = 'dock-task-flight';
    ghost.setAttribute('aria-hidden','true');
    ghost.inert = true;
    ghost.textContent = source.querySelector('strong')?.textContent ?? '';
    Object.assign(ghost.style,{position:'fixed',left:`${from.x}px`,top:`${from.y}px`,width:`${from.width}px`,height:`${from.height}px`,pointerEvents:'none',zIndex:'1000',color:'#d4dec9',fontSize:'12px',display:'grid',alignItems:'center',padding:'10px',boxSizing:'border-box'});
    document.body.appendChild(ghost);
    this.flight = ghost;
    this.flightRaf = requestAnimationFrame(() => {
      this.flightRaf = null;
      const target = document.querySelector<HTMLElement>('.console-card.is-focus')?.getBoundingClientRect();
      if (!target || this.flight !== ghost) { this.clearFlight(); return; }
      const dx = target.x + target.width / 2 - from.x - from.width / 2;
      const dy = target.y + target.height / 2 - from.y - from.height / 2;
      const animation = ghost.animate([{transform:'translate(0,0) scale(1)',opacity:.85},{transform:`translate(${dx}px,${dy}px) scale(1.25)`,opacity:0}],{duration:240,easing:'cubic-bezier(.2,.75,.2,1)',fill:'forwards'});
      this.flightAnimation = animation;
      animation.onfinish = () => { if(this.flight === ghost) this.clearFlight(); };
    });
  }

  private clearFlight(): void {
    if(this.flightRaf !== null) cancelAnimationFrame(this.flightRaf);
    this.flightRaf = null;
    if(this.flightAnimation) this.flightAnimation.onfinish = null;
    this.flightAnimation?.cancel();
    this.flightAnimation = null;
    this.flight?.remove();
    this.flight = null;
  }

  private startReturnFlight(entry:DockEntry,side:'waiting'|'backup'):void {
    if(typeof document==='undefined'||typeof matchMedia==='undefined'||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    const source=document.querySelector<HTMLElement>('.console-card.is-focus')?.getBoundingClientRect();
    if(!source)return;
    if(this.returnFlightRaf!==null)cancelAnimationFrame(this.returnFlightRaf);
    this.returnFlightRaf=requestAnimationFrame(()=>{
      this.returnFlightRaf=null;
      const destination=Array.from(this.hostElement.nativeElement.querySelectorAll<HTMLElement>(`.constellation-star.${side}`)).find(node=>node.dataset['taskId']===entry.taskId)?.getBoundingClientRect()
        ?? this.hostElement.nativeElement.querySelector<HTMLElement>(`.constellation-more.${side}`)?.getBoundingClientRect();
      if(!destination)return;
      const ghost=document.createElement('div');if(typeof ghost.animate!=='function')return;
      ghost.className='dock-task-return-flight';ghost.inert=true;ghost.setAttribute('aria-hidden','true');ghost.textContent=entry.title;
      const from={x:source.x+source.width/2-56,y:source.y+source.height/2-28};
      Object.assign(ghost.style,{position:'fixed',left:`${from.x}px`,top:`${from.y}px`,width:'112px',height:'56px',display:'grid',alignItems:'center',overflow:'hidden',fontSize:'12px',color:side==='waiting'?'#d0ae76':'#a8b5a9',zIndex:'1000',pointerEvents:'none'});
      document.body.appendChild(ghost);
      const animation=ghost.animate([{transform:'translate(0,0) scale(1.15)',opacity:.7},{transform:`translate(${destination.x-from.x}px,${destination.y-from.y}px) scale(.8)`,opacity:0}],{duration:240,easing:'cubic-bezier(.2,.75,.2,1)',fill:'forwards'});
      this.returnFlights.set(ghost,animation);
      animation.onfinish=()=>{this.returnFlights.delete(ghost);ghost.remove();};
    });
  }

  private clearReturnFlights():void {
    if(this.returnFlightRaf!==null)cancelAnimationFrame(this.returnFlightRaf);this.returnFlightRaf=null;
    for(const [ghost,animation] of this.returnFlights){animation.onfinish=null;animation.cancel();ghost.remove();}
    this.returnFlights.clear();
  }

  formatTime(minutes: number): string {
    return formatDockMinutes(minutes);
  }

  getAppearDelay(taskId: string, lane: DockLane): string {
    const seed = hashCode(`${taskId}:${lane}:appear`);
    const minDelay = lane === 'combo-select' ? PARKING_CONFIG.RADAR_COMBO_MIN_DELAY_MS : PARKING_CONFIG.RADAR_BACKUP_MIN_DELAY_MS;
    const spread = lane === 'combo-select' ? PARKING_CONFIG.RADAR_COMBO_DELAY_SPREAD_MS : PARKING_CONFIG.RADAR_BACKUP_DELAY_SPREAD_MS;
    return `${Math.round(minDelay + (rand(seed) * spread))}ms`;
  }

  resolveOpacity(taskId: string, baseOpacity: number): number {
    if (!this.groupSwitchEnabled()) return baseOpacity;
    const group = this.pendingEntryGroupByTaskId().get(taskId);
    if (!group) return baseOpacity * 0.35;
    return group === this.activeGroup() ? baseOpacity : baseOpacity * 0.3;
  }

  resolveProjectName(entry: DockEntry): string {
    if (!entry.sourceProjectId) return '共享仓';
    return this.projectMetaById().get(entry.sourceProjectId)?.name ?? '未知项目';
  }

  resolveProjectColor(entry: DockEntry): string {
    if (!entry.sourceProjectId) return PARKING_CONFIG.RADAR_PROJECT_SHARED_COLOR;
    const explicit = this.projectMetaById().get(entry.sourceProjectId)?.color;
    if (explicit) return explicit;
    return this.hashProjectColor(entry.sourceProjectId);
  }

  resolveStatusLabel(status: DockEntry['status']): string {
    switch (status) {
      case 'wait_finished': return '等待结束';
      case 'stalled': return '停滞';
      case 'pending_start': return '可行动';
      case 'suspended_waiting': return '等待中';
      case 'focusing': return '专注中';
      case 'completed': return '已完成';
      default: return '待处理';
    }
  }

  resolvePreviewReason(entry: DockEntry): string {
    if (entry.status === 'wait_finished') return '等待窗口已结束，确认下一步后可恢复处理。';
    if (entry.status === 'stalled') return '任务处于停滞状态，先检查上下文再决定是否继续。';
    if (entry.status === 'suspended_waiting') return '任务仍在等待外部条件，可先检查等待时间。';
    const group = this.pendingEntryGroupByTaskId().get(entry.taskId);
    if (group === 'homologous-advancement') return '与当前工作同源，适合保持推进方向。';
    if (group === 'cognitive-downgrade') return '低负荷候选，适合作为恢复阶段的后续任务。';
    if (group === 'asynchronous-boot') return '任务可在等待其他工作时并行启动。';
    return entry.lane === 'backup' ? '这是等待中的任务，确认条件满足后可恢复处理。' : '这是可行动候选，检查任务说明后可开始下一步。';
  }

  private orderActionableEntries(entries: DockEntry[]): DockEntry[] {
    const priority: Record<DockEntry['status'], number> = {
      wait_finished: 0,
      stalled: 1,
      pending_start: 2,
      suspended_waiting: 3,
      focusing: 4,
      completed: 5,
    };
    return entries
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => priority[a.entry.status] - priority[b.entry.status] || a.index - b.index)
      .map(item => item.entry);
  }

  private canPresent(): boolean {
    return this.interactive && !this.engine.isFocusTransitionBlocking();
  }

  private canInteract(): boolean {
    return this.canMutate && this.canPresent();
  }

  private focusMobileDrawerCloseButton(): void {
    document.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-task-drawer-close"]')
      ?.focus();
  }

  private scheduleMobileDrawerFocus(): void {
    this.cancelMobileDrawerFocusRaf();
    this.mobileDrawerFocusRaf = requestAnimationFrame(() => {
      this.mobileDrawerFocusRaf = null;
      this.portalMobileDrawerToBody();
      this.focusMobileDrawerCloseButton();
    });
  }

  private cancelMobileDrawerFocusRaf(): void {
    if (this.mobileDrawerFocusRaf === null) return;
    cancelAnimationFrame(this.mobileDrawerFocusRaf);
    this.mobileDrawerFocusRaf = null;
  }

  private portalMobileDrawerToBody(): void {
    if (typeof document === 'undefined') return;
    const drawer = this.hostElement.nativeElement.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-task-drawer"]');
    const backdrop = this.hostElement.nativeElement.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-drawer-backdrop"]');
    if (drawer && drawer.parentElement !== document.body) {
      this.mobileDrawerOriginalParent = drawer.parentNode;
      this.mobileDrawerOriginalNextSibling = drawer.nextSibling;
      document.body.appendChild(drawer);
    }
    if (backdrop && backdrop.parentElement !== document.body) {
      this.mobileBackdropOriginalParent = backdrop.parentNode;
      this.mobileBackdropOriginalNextSibling = backdrop.nextSibling;
      document.body.appendChild(backdrop);
    }
    this.previousBodyOverflow ??= document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }

  private restoreMobileDrawerFromBody(): void {
    if (typeof document === 'undefined') return;
    const drawer = document.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-task-drawer"]');
    const backdrop = document.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-drawer-backdrop"]');
    if (drawer && this.mobileDrawerOriginalParent) {
      this.mobileDrawerOriginalParent.insertBefore(drawer, this.mobileDrawerOriginalNextSibling);
    }
    if (backdrop && this.mobileBackdropOriginalParent) {
      this.mobileBackdropOriginalParent.insertBefore(backdrop, this.mobileBackdropOriginalNextSibling);
    }
    if (this.previousBodyOverflow !== null) {
      document.body.style.overflow = this.previousBodyOverflow;
      this.previousBodyOverflow = null;
    }
    this.mobileDrawerOriginalParent = null;
    this.mobileDrawerOriginalNextSibling = null;
    this.mobileBackdropOriginalParent = null;
    this.mobileBackdropOriginalNextSibling = null;
  }

  private scheduleMobileRailPortal(): void {
    if (typeof document === 'undefined' || this.mobileRailPortalRaf !== null) return;
    this.mobileRailPortalRaf = requestAnimationFrame(() => {
      this.mobileRailPortalRaf = null;
      const rail = this.hostElement.nativeElement.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-candidate-rail"]');
      if (!rail || rail.parentElement === document.body) return;
      this.mobileRailOriginalParent = rail.parentNode;
      this.mobileRailOriginalNextSibling = rail.nextSibling;
      document.body.appendChild(rail);
    });
  }

  private cancelMobileRailPortalRaf(): void {
    if (this.mobileRailPortalRaf === null) return;
    cancelAnimationFrame(this.mobileRailPortalRaf);
    this.mobileRailPortalRaf = null;
  }

  private restoreMobileRailFromBody(): void {
    const rail = document.querySelector<HTMLElement>('[data-testid="dock-v3-mobile-candidate-rail"]');
    if (rail && this.mobileRailOriginalParent) {
      this.mobileRailOriginalParent.insertBefore(rail, this.mobileRailOriginalNextSibling);
    }
    this.mobileRailOriginalParent = null;
    this.mobileRailOriginalNextSibling = null;
  }

  private scheduleRadarControlsPortal(): void {
    if (typeof document === 'undefined' || this.radarControlsPortalRaf !== null) return;
    this.radarControlsPortalRaf = requestAnimationFrame(() => {
      this.radarControlsPortalRaf = null;
      const controls = this.hostElement.nativeElement.querySelector<HTMLElement>(
        '[data-testid="dock-v3-radar-edge-controls"]',
      );
      if (!controls || controls.parentElement === document.body) return;
      this.radarControlsOriginalParent = controls.parentNode;
      this.radarControlsOriginalNextSibling = controls.nextSibling;
      document.body.appendChild(controls);
    });
  }

  private cancelRadarControlsPortalRaf(): void {
    if (this.radarControlsPortalRaf === null) return;
    cancelAnimationFrame(this.radarControlsPortalRaf);
    this.radarControlsPortalRaf = null;
  }

  private restoreRadarControlsFromBody(): void {
    if (typeof document === 'undefined') return;
    const controls = document.querySelector<HTMLElement>('[data-testid="dock-v3-radar-edge-controls"]');
    if (controls && this.radarControlsOriginalParent) {
      this.radarControlsOriginalParent.insertBefore(controls, this.radarControlsOriginalNextSibling);
    }
    this.radarControlsOriginalParent = null;
    this.radarControlsOriginalNextSibling = null;
  }

  private focusMobileTaskRow(taskId: string): void {
    const encodedId = CSS.escape(taskId);
    this.hostElement.nativeElement
      .querySelector<HTMLElement>(`[data-testid="dock-v3-mobile-task-drawer"] [data-task-id="${encodedId}"]`)
      ?.focus();
  }

  private clearPromotionTimer(): void {
    if (this.promotionTimer === null) return;
    clearTimeout(this.promotionTimer);
    this.promotionTimer = null;
  }

  private isRadarTaskVisible(taskId: string): boolean {
    return this.engine.orderedDockEntries().some(item => item.taskId === taskId)
      || this.comboEntries().some(item => item.taskId === taskId)
      || this.backupEntries().some(item => item.taskId === taskId);
  }

  private layoutRadarEntries(
    entries: DockEntry[],
    lane: DockLane,
    radiusX: number,
    radiusY: number,
  ): RadarLayoutItem[] {
    this.overlayAvoidRects();
    return layoutEntries(
      entries,
      lane,
      radiusX,
      radiusY,
      this.radarLayoutConfig,
      this.pendingEntryGroupByTaskId(),
      this.overlayAvoidRects(),
    );
  }

  private scheduleHoverFloatRemoval(taskId: string): void {
    this.clearHoverExitTimer(taskId);
    const timer = setTimeout(() => {
      this.hoverExitTimers.delete(taskId);
      this.hoverFloatIds.update(prev => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }, this.hoverExitLingerMs);
    this.hoverExitTimers.set(taskId, timer);
  }

  private scheduleFocusFloatRemoval(taskId: string): void {
    this.clearFocusExitTimer(taskId);
    const timer = setTimeout(() => {
      this.focusExitTimers.delete(taskId);
      this.focusFloatIds.update(prev => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }, this.hoverExitLingerMs);
    this.focusExitTimers.set(taskId, timer);
  }

  private clearHoverExitTimer(taskId: string): void {
    if (!this.hoverExitTimers.has(taskId)) return;
    clearTimeout(this.hoverExitTimers.get(taskId)!);
    this.hoverExitTimers.delete(taskId);
  }

  private clearFocusExitTimer(taskId: string): void {
    if (!this.focusExitTimers.has(taskId)) return;
    clearTimeout(this.focusExitTimers.get(taskId)!);
    this.focusExitTimers.delete(taskId);
  }

  private scheduleEnteringCleanup(taskId: string): void {
    this.clearEnteringTimer(taskId);
    const timer = setTimeout(() => {
      this.enteringTimers.delete(taskId);
      this.enteringTaskIds.update(prev => {
        if (!prev.has(taskId)) return prev;
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }, PARKING_CONFIG.MOTION.radar.appearMs + PARKING_CONFIG.RADAR_APPEAR_BUFFER_MS);
    this.enteringTimers.set(taskId, timer);
  }

  private clearEnteringTimer(taskId: string): void {
    if (!this.enteringTimers.has(taskId)) return;
    clearTimeout(this.enteringTimers.get(taskId)!);
    this.enteringTimers.delete(taskId);
  }

  private clearRadarReturnTimer(taskId: string): void {
    if (!this.radarReturnTimers.has(taskId)) return;
    clearTimeout(this.radarReturnTimers.get(taskId)!);
    this.radarReturnTimers.delete(taskId);
  }

  private scheduleOverlayAvoidRectRefresh(): void {
    if (typeof window === 'undefined') return;
    if (this.overlayAvoidRefreshRaf !== null) {
      cancelAnimationFrame(this.overlayAvoidRefreshRaf);
    }
    this.overlayAvoidRefreshRaf = requestAnimationFrame(() => {
      this.overlayAvoidRefreshRaf = null;
      this.refreshOverlayAvoidRects();
    });
  }

  private refreshOverlayAvoidRects(): void {
    if (typeof document === 'undefined') {
      this.overlayAvoidRects.set([]);
      return;
    }

    const hostRect = this.hostElement.nativeElement.getBoundingClientRect();
    const viewportCenterX = typeof window === 'undefined' ? 0 : window.innerWidth / 2;
    const viewportCenterY = typeof window === 'undefined' ? 0 : window.innerHeight / 2;
    this.hostElement.nativeElement.style.setProperty(
      '--radar-host-offset-x',
      `${hostRect.left + (hostRect.width / 2) - viewportCenterX}px`,
    );
    this.hostElement.nativeElement.style.setProperty(
      '--radar-host-offset-y',
      `${hostRect.top + (hostRect.height / 2) - viewportCenterY}px`,
    );
    const originX = hostRect.left;
    const originY = hostRect.top;
    const selectors = [
      '[data-testid="dock-v3-status-machine-container"]',
      '[data-testid="dock-v3-radar-edge-controls"]',
      '[data-testid="dock-v3-focus-exit-btn"]',
      '[data-testid="dock-v3-hud-settings"]',
      '[data-testid="dock-v3-backup-fab"]',
      '[data-testid="dock-v3-pending-decision"]',
      '[data-testid="dock-v3-blank-period-card"]',
    ];

    const next: RadarAvoidRect[] = [];
    selectors.forEach(selector => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) return;
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      next.push({
        centerX: rect.left + (rect.width / 2) - originX,
        centerY: rect.top + (rect.height / 2) - originY,
        halfWidth: (rect.width / 2) + 12,
        halfHeight: (rect.height / 2) + 10,
      });
    });

    this.overlayAvoidRects.set(next);
  }

  private readProjectColor(project: unknown): string | null {
    if (!project || typeof project !== 'object') return null;
    const source = project as Record<string, unknown>;
    const color =
      source.color ??
      source.accentColor ??
      source.themeColor;
    if (typeof color !== 'string') return null;
    const normalized = color.trim();
    return normalized ? normalized : null;
  }

  private hashProjectColor(projectId: string): string {
    const palette = PARKING_CONFIG.RADAR_PROJECT_COLOR_PALETTE;
    const index = hashCode(projectId) % palette.length;
    return palette[index] ?? PARKING_CONFIG.RADAR_PROJECT_SHARED_COLOR;
  }
}
