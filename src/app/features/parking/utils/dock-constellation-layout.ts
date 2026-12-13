import type { DockEntry } from '../../../../models/parking-dock';

export function isWaitingEntry(entry: DockEntry): boolean {
  return entry.status === 'suspended_waiting' || entry.status === 'wait_finished';
}

/** Absolute deadline is stable, so ordering never depends on the current clock. */
export function waitingDeadlineMs(entry: DockEntry): number | null {
  if (!isWaitingEntry(entry)) return null;
  if (!entry.waitStartedAt) return entry.status === 'wait_finished' ? 0 : null;
  const waitMinutes = entry.waitMinutes;
  if (!waitMinutes || !Number.isFinite(waitMinutes) || waitMinutes <= 0) return entry.status === 'wait_finished' ? 0 : null;
  const start = Date.parse(entry.waitStartedAt);
  const deadline = start + waitMinutes * 60_000;
  return Number.isFinite(deadline) ? deadline : null;
}

/** Unknown deadlines stay unknown; they must never look ready to resume. */
export function waitingRemainingMs(entry: DockEntry, now: number): number | null {
  const deadline = waitingDeadlineMs(entry);
  if (deadline === null || !Number.isFinite(now)) return null;
  if (entry.status === 'wait_finished') return 0;
  const waitMinutes = entry.waitMinutes;
  if (!waitMinutes) return null;
  // A future waitStartedAt means the wait has not begun; never exceed its configured duration.
  return Math.min(waitMinutes * 60_000, Math.max(0, deadline - now));
}

export interface ConstellationPoint { entry: DockEntry; x: number; y: number; slot: number; remainingMs: number | null; }
interface Viewport { width: number; height: number; }
const TARGET_HEIGHT = 56;
const SLOT_GAP = 12;
const JITTER = 4;
const MAX_VERTICAL_SPAN = 190;

function verticalSpan(viewport: Viewport): number { return Math.max(0,Math.min(MAX_VERTICAL_SPAN,viewport.height / 2 - 156)); }

/** Capacity follows actual click-target space, including jitter and safe header/footer areas. */
export function constellationCapacity(viewport: Viewport): number {
  return Math.max(1,Math.min(6,Math.floor(2 * verticalSpan(viewport) / (TARGET_HEIGHT + SLOT_GAP + 2 * JITTER)) + 1));
}

function hashId(value: string): number {
  let hash = 2166136261;
  for (let index=0;index<value.length;index++) hash = Math.imul(hash ^ value.charCodeAt(index),16777619);
  return hash >>> 0;
}

/** Log scale distinguishes both the next few minutes and waits lasting hours; other tasks cannot change it. */
export function waitingDistanceFraction(remainingMs: number | null): number {
  return remainingMs === null ? 1 : Math.min(1,Math.log1p(Math.max(0,remainingMs) / 60_000) / Math.log1p(1440));
}

/** Retain surviving slots; only new tasks fill holes. No force simulation or count-based redistribution. */
export function layoutConstellation(entries: readonly DockEntry[], side: 'waiting' | 'backup', viewport: Viewport, now: number, previous: readonly ConstellationPoint[] = []): ConstellationPoint[] {
  const mainHalf = Math.min(580, Math.max(420, viewport.width * .4)) / 2;
  const innerX = mainHalf + 80;
  const outerX = viewport.width / 2 - 80;
  const span = verticalSpan(viewport);
  const capacity = constellationCapacity(viewport);
  const innerRadius = Math.hypot(innerX, span + JITTER);
  const outerRadius = Math.max(innerRadius, outerX);
  const sorted = [...entries].sort((a,b) => a.taskId.localeCompare(b.taskId)).slice(0,capacity);
  // Waiting stars fan out from the horizontal axis: the next task to resume sits nearest the card,
  // longer waits move toward the corners. Backup stars keep a hashed, ID-stable scatter.
  const ranked = side === 'waiting'
    ? [...sorted].sort((a,b) => {
        const da = waitingDeadlineMs(a);
        const db = waitingDeadlineMs(b);
        const ka = da === null ? Infinity : da;
        const kb = db === null ? Infinity : db;
        return (ka - kb) || (a.dockedOrder ?? 0) - (b.dockedOrder ?? 0) || a.taskId.localeCompare(b.taskId);
      })
    : sorted;
  const ids = new Set(sorted.map(entry=>entry.taskId));
  const slots = new Map<string,number>();
  const occupied = new Set<number>();
  for (const point of previous) {
    if (!ids.has(point.entry.taskId) || !Number.isInteger(point.slot) || point.slot < 0 || point.slot >= capacity || occupied.has(point.slot)) continue;
    slots.set(point.entry.taskId,point.slot);
    occupied.add(point.slot);
  }
  const center = (capacity - 1) / 2;
  const centerOut = Array.from({length: capacity}, (_, slot) => slot)
    .sort((a,b) => Math.abs(a - center) - Math.abs(b - center) || a - b);
  for (const entry of ranked) {
    if (slots.has(entry.taskId)) continue;
    const rank = ranked.indexOf(entry);
    const preferred = side === 'waiting' ? centerOut[rank] : hashId(entry.taskId) % capacity;
    for (let offset=0;offset<capacity;offset++) {
      const slot = side === 'waiting' ? centerOut[(rank + offset) % capacity] : (preferred + offset) % capacity;
      if (occupied.has(slot)) continue;
      slots.set(entry.taskId,slot);occupied.add(slot);break;
    }
  }
  return sorted.map((entry,index) => {
    const slot = slots.get(entry.taskId) ?? index;
    const jitter = ((hashId(`${entry.taskId}:vertical`) % 1001) / 1000 * 2 - 1) * JITTER;
    const y = capacity === 1 ? 0 : -span + 2 * span * slot / (capacity - 1) + jitter;
    const remainingMs = waitingRemainingMs(entry,now);
    const fraction = side === 'waiting'
      ? waitingDistanceFraction(remainingMs)
      : .1 + (hashId(`${entry.taskId}:radius`) % 1001) / 1000 * .8;
    const radius = innerRadius + (outerRadius - innerRadius) * fraction;
    const x = Math.sqrt(Math.max(innerX * innerX, radius * radius - y * y));
    return {entry,x:side === 'waiting' ? -x : x,y,slot,remainingMs};
  });
}
