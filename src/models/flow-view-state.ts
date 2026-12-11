/**
 * FlowViewState - 流程图视图状态定义
 * 
 * 集中管理 FlowViewComponent 的所有状态，便于：
 * - 状态类型检查
 * - 状态初始化
 * - 状态重置
 */

import { Connection, Task } from './core-types';

/**
 * 连接类型选择对话框数据
 */
export interface LinkTypeDialogData {
  show: boolean;
  sourceId: string;
  targetId: string;
  sourceTask: Task | null;
  targetTask: Task | null;
  x: number;
  y: number;
}

/**
 * 连接线数据引用（GoJS ObjectData 包装）
 */
export interface LinkDataRef {
  data: Record<string, unknown>;
}

/**
 * 移动端连接线删除提示数据
 */
export interface LinkDeleteHint {
  link: LinkDataRef;
  x: number;
  y: number;
  /** 是否跨树连接 */
  isCrossTree: boolean;
}

/**
 * 连接块编辑器模式
 */
export type ConnectionEditorMode = 'preview' | 'edit';

/**
 * 连接块编辑器数据（流程图视图中浮动编辑面板）
 */
export interface ConnectionEditorData {
  sourceId: string;
  targetId: string;
  /** 跨树关联的 canonical entity ID；父子关系或旧快照可省略。 */
  connectionId?: string;
  /** 跨树关联的语义类型；undefined 表示旧数据未分类，不得自动推断。 */
  relationKind?: Connection['relationKind'];
  /** 联系块标题（外显内容） */
  title: string;
  /** 联系块详细描述 */
  description: string;
  /** 当前打开的是跨树关联还是父子关系 */
  isCrossTree: boolean;
  /** 当前浮层模式：预览或编辑 */
  mode: ConnectionEditorMode;
  x: number;
  y: number;
}

/**
 * 移动端连接线操作菜单数据
 * 长按连接线时显示，提供编辑和删除两个操作
 */
export interface LinkActionMenu {
  link: LinkDataRef;
  x: number;
  y: number;
  /** 是否跨树连接（用于 UI 文案和功能区分） */
  isCrossTree: boolean;
}

/**
 * 面板位置
 */
export interface PanelPosition {
  x: number;
  y: number;
}

/**
 * 拖动状态
 */
export interface DragState {
  isDragging: boolean;
  startX: number;
  startY: number;
  offsetX: number;
  offsetY: number;
}

/**
 * 待分配块触摸拖动状态
 */
export interface UnassignedTouchState {
  task: Task | null;
  startX: number;
  startY: number;
  isDragging: boolean;
  longPressTimer: ReturnType<typeof setTimeout> | null;
  ghost: HTMLElement | null;
}

/**
 * 流程图视图完整状态
 */
export interface FlowViewState {
  // ========== 选中状态 ==========
  /** 当前选中的任务ID */
  selectedTaskId: string | null;
  
  // ========== 连接模式 ==========
  /** 是否处于连接模式 */
  isLinkMode: boolean;
  /** 连接模式下选中的源任务 */
  linkSourceTask: Task | null;
  /** 连接类型选择对话框数据 */
  linkTypeDialog: LinkTypeDialogData | null;
  
  // ========== 编辑器状态 ==========
  /** 联系块编辑器数据 */
  connectionEditorData: ConnectionEditorData | null;
  /** 联系块编辑器位置（可拖动） */
  connectionEditorPos: PanelPosition;
  
  // ========== 面板状态 ==========
  /** 任务详情面板位置（桌面端可拖动） */
  taskDetailPos: PanelPosition;
  /** 底部抽屉高度（vh 单位，移动端） */
  drawerHeight: number;
  /** 是否正在调整抽屉高度 */
  isResizingDrawer: boolean;
  
  // ========== 调色板状态 ==========
  /** 调色板区域高度（px） */
  paletteHeight: number;
  /** 拖放目标是否激活（高亮待分配区域） */
  isDropTargetActive: boolean;
  /** 当前正在拖动的待分配任务ID */
  unassignedDraggingId: string | null;
  
  // ========== 删除确认 ==========
  /** 待删除确认的任务 */
  deleteConfirmTask: Task | null;
  /** 删除时是否保留子任务 */
  deleteKeepChildren: boolean;
  
  // ========== 移动端提示 ==========
  /** 连接线删除提示（移动端） */
  linkDeleteHint: LinkDeleteHint | null;
  /** 移动端连接线操作菜单（长按显示） */
  linkActionMenu: LinkActionMenu | null;
  
  // ========== 错误状态 ==========
  /** 流程图初始化错误信息 */
  diagramError: string | null;
}

/**
 * 创建初始拖动状态
 */
export function createInitialDragState(): DragState {
  return {
    isDragging: false,
    startX: 0,
    startY: 0,
    offsetX: 0,
    offsetY: 0
  };
}

/**
 * 创建初始触摸状态
 */
export function createInitialUnassignedTouchState(): UnassignedTouchState {
  return {
    task: null,
    startX: 0,
    startY: 0,
    isDragging: false,
    longPressTimer: null,
    ghost: null
  };
}
