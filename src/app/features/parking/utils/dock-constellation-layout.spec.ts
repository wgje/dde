import {describe,it,expect} from 'vitest';
import type {DockEntry} from '../../../../models/parking-dock';
import {constellationCapacity,layoutConstellation,waitingDeadlineMs,waitingDistanceFraction,waitingRemainingMs} from './dock-constellation-layout';
const now=Date.parse('2026-12-13T10:00:00Z');
function task(id:string,minutes:number):DockEntry { return {taskId:id,status:'suspended_waiting',waitMinutes:minutes,waitStartedAt:new Date(now).toISOString()} as DockEntry; }
describe('waiting constellation geometry',()=>{
  it('never treats missing or invalid deadlines as ready',()=>{
    expect(waitingRemainingMs(task('a',2),now)).toBe(120_000);
    expect(waitingRemainingMs(task('a',2),now+120_000)).toBe(0);
    for(const entry of [{...task('a',2),waitStartedAt:'bad'},task('a',Infinity),task('a',0),task('a',-1)])expect(waitingRemainingMs(entry,now)).toBeNull();
    expect(waitingRemainingMs(task('a',2),NaN)).toBeNull();
    expect(waitingRemainingMs({...task('a',2),status:'wait_finished'},now)).toBe(0);
  });
  it('exposes a clock-independent deadline and clamps a future start',()=>{
    expect(waitingDeadlineMs(task('a',2))).toBe(now+120_000);
    expect(waitingDeadlineMs({...task('a',2),status:'wait_finished'})).toBe(now+120_000);
    expect(waitingDeadlineMs({...task('a',2),waitStartedAt:'bad'})).toBeNull();
    const future={...task('a',5),waitStartedAt:new Date(now+600_000).toISOString()};
    expect(waitingRemainingMs(future,now)).toBe(300_000);
  });
  it('shows six stars on a standard desktop and four on a short viewport',()=>{
    expect(constellationCapacity({width:1440,height:900})).toBe(6);
    expect(constellationCapacity({width:1025,height:798})).toBe(6);
    expect(constellationCapacity({width:1024,height:600})).toBe(4);
  });
  it.each([[1440,900],[1280,800],[1025,798],[1024,600],[980,460]])('keeps click targets apart, clear of the main card and above footer at %sx%s',(width,height)=>{
    const tasks=Array.from({length:12},(_,i)=>task(String(i),[1,2,8,20,45,120][i%6]));
    const viewport={width,height};
    for(const side of ['waiting','backup'] as const){
      const points=layoutConstellation(tasks,side,viewport,now);
      expect(points).toHaveLength(constellationCapacity(viewport));
      expect(points).toEqual(layoutConstellation([...tasks].reverse(),side,viewport,now));
      const mainHalf=Math.min(580,Math.max(420,width*.4))/2;
      for(const p of points){
        expect(Math.abs(p.x)-56).toBeGreaterThan(mainHalf);
        expect(Math.abs(p.x)+56).toBeLessThan(width/2);
        expect(height/2+p.y-28).toBeGreaterThan(114);
        expect(height/2+p.y+28).toBeLessThan(height-114);
        for(const q of points)if(p!==q)expect(Math.abs(p.y-q.y)).toBeGreaterThanOrEqual(68);
      }
    }
  });
  it('orders waiting stars from the card outward by absolute deadline',()=>{
    const viewport={width:1440,height:900};
    const entries=[
      {...task('ready',1),status:'wait_finished' as const},
      task('two',2),task('eight',8),task('twenty',20),task('fortyFive',45),task('twoHours',120),
    ];
    const points=layoutConstellation(entries,'waiting',viewport,now);
    expect(points).toHaveLength(6);
    const byId=new Map(points.map(point=>[point.entry.taskId,point]));
    const ordered=['ready','two','eight','twenty','fortyFive','twoHours'].map(id=>byId.get(id)!);
    const center=(ordered.length-1)/2;
    for(let index=1;index<ordered.length;index++)expect(Math.abs(ordered[index].slot-center)).toBeGreaterThanOrEqual(Math.abs(ordered[index-1].slot-center));
    expect(ordered[0].slot).toBe(2);
  });
  it('keeps waiting slots when a new task arrives',()=>{
    const viewport={width:1440,height:900};
    const entries=[task('a',30),task('b',10),task('c',60),task('d',5)];
    const first=layoutConstellation(entries,'waiting',viewport,now);
    const next=layoutConstellation([...entries,task('e',20)],'waiting',viewport,now,first);
    for(const point of first)expect(next.find(candidate=>candidate.entry.taskId===point.entry.taskId)).toEqual(point);
  });
  it('keeps backup geometry independent of the clock',()=>{
    const entries=[{...task('a',30),status:'pending_start' as const},{...task('b',10),status:'pending_start' as const}];
    const viewport={width:1440,height:900};
    expect(layoutConstellation(entries,'backup',viewport,now+3_600_000)).toEqual(layoutConstellation(entries,'backup',viewport,now));
  });
  it('retains survivor coordinates and fills a released slot without rearranging the star field',()=>{
    const viewport={width:1440,height:900};
    const entries=['a','b','c','d'].map(id=>task(id,20));
    const first=layoutConstellation(entries,'backup',viewport,now);
    const removed=layoutConstellation(entries.slice(1),'backup',viewport,now,first);
    const added=layoutConstellation([...entries.slice(1),task('z',40)],'backup',viewport,now,removed);
    for(const p of first.slice(1)){
      expect(removed.find(q=>q.entry.taskId===p.entry.taskId)).toEqual(p);
      expect(added.find(q=>q.entry.taskId===p.entry.taskId)).toEqual(p);
    }
    expect(new Set(added.map(p=>p.slot)).size).toBe(added.length);
  });
  it('moves only waiting radii inward as time advances and distinguishes hour-scale waits',()=>{
    const entries=[0,2,20,120,480].map((minutes,i)=>minutes?task(String(i),minutes):{...task(String(i),1),status:'wait_finished' as const});
    const viewport={width:1440,height:900};
    const before=layoutConstellation(entries,'waiting',viewport,now);
    const after=layoutConstellation(entries,'waiting',viewport,now+1000,before);
    before.forEach((p,i)=>{
      expect(after[i].y).toBe(p.y);
      expect(Math.hypot(after[i].x,after[i].y)).toBeLessThanOrEqual(Math.hypot(p.x,p.y));
      expect(Math.abs(after[i].x-p.x)).toBeLessThan(1);
      if(i)expect(Math.hypot(p.x,p.y)).toBeGreaterThan(Math.hypot(before[i-1].x,before[i-1].y));
    });
    expect(waitingDistanceFraction(480*60_000)-waitingDistanceFraction(120*60_000)).toBeGreaterThan(.18);
    expect(waitingDistanceFraction(null)).toBe(1);
    expect(waitingDistanceFraction(-1)).toBe(0);
    expect(waitingDistanceFraction(Number.MAX_VALUE)).toBe(1);
  });
  it('repacks safely when capacity shrinks without duplicate slots',()=>{
    const entries=Array.from({length:6},(_,i)=>task(String(i),20));
    const large=layoutConstellation(entries,'backup',{width:1440,height:900},now);
    const small=layoutConstellation(entries,'backup',{width:1024,height:600},now,large);
    expect(small.length).toBeLessThan(large.length);
    expect(new Set(small.map(p=>p.slot)).size).toBe(small.length);
    expect(small.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y))).toBe(true);
  });
});
