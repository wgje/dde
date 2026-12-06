import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Task } from '../models';
import { collectTaskSubtreeIds, projectVisibleTaskHierarchy, taskSiblingLabel } from './task-visible-hierarchy';
const task = (fields: Partial<Task> = {}): Task => ({id:randomUUID(),title:'Task',content:'body',stage:1,parentId:null,rank:100,order:1,status:'active',x:70,y:80,displayId:'1',createdDate:'2026-12-06',...fields});
describe('read-only visible task hierarchy',()=>{
 it('keeps canonical objects when no topology is hidden',()=>{const a=task(),b=task({parentId:a.id,stage:2,displayId:'1,a'});expect(projectVisibleTaskHierarchy([a,b])).toEqual([a,b]);expect(projectVisibleTaskHierarchy([a,b])[1]).toBe(b);});
 it.each(['archived','deleted'] as const)('bridges %s intermediates and restores without payload loss',mode=>{
  const a=task(), b=task({parentId:a.id,stage:2,displayId:'1,a',...(mode==='archived'?{status:'archived'}:{deletedAt:'2026-12-06'})});
  const c=task({parentId:b.id,stage:3,displayId:'1,a,a',status:'completed',priority:'high',content:'keep me'});
  const source=structuredClone([a,b,c]);const view=projectVisibleTaskHierarchy([a,b,c]);
  expect(view[1]).toMatchObject({id:c.id,parentId:a.id,stage:2,status:'completed',priority:'high',content:'keep me',x:70,y:80});expect([a,b,c]).toEqual(source);
  const restored={...b,status:'active' as const,deletedAt:null};expect(projectVisibleTaskHierarchy([a,restored,c])[2]).toBe(c);
 });
 it('handles hidden roots beside unrelated roots without duplicate labels',()=>{
  const a=task({status:'archived'}), other=task(),c=task({parentId:a.id,stage:2,displayId:'1,a'}),g=task({parentId:c.id,stage:3,displayId:'1,a,a'});
  const view=projectVisibleTaskHierarchy([a,other,c,g]);expect(view.find(t=>t.id===c.id)).toMatchObject({stage:1,parentId:null});expect(new Set(view.map(t=>t.displayId)).size).toBe(view.length);expect(view.find(t=>t.id===g.id)?.displayId).toBe(view.find(t=>t.id===c.id)?.displayId+',a');
 });
 it('keeps floating tasks floating and never cascades status/parking/attention',()=>{
  const a=task({stage:null,status:'archived'}),b=task({parentId:a.id,stage:null,displayId:'?',parkingMeta:{state:'parked'} as Task['parkingMeta'],attentionMeta:{items:[]} as Task['attentionMeta']});
  const [shown]=projectVisibleTaskHierarchy([a,b]);expect(shown).toMatchObject({stage:null,parentId:null,status:'active',displayId:'?',parkingMeta:b.parkingMeta,attentionMeta:b.attentionMeta});
 });
 it('is deterministic under input reorder and supports over 26 siblings',()=>{
  const a=task({status:'archived'}),root=task({parentId:a.id,stage:2});const children=Array.from({length:30},(_,i)=>task({parentId:root.id,stage:3,rank:i,displayId:'1,a,'+i}));
  const input=[a,root,...children], view=projectVisibleTaskHierarchy(input);expect(new Set(view.map(t=>t.displayId)).size).toBe(view.length);expect(taskSiblingLabel(26)).toBe('aa');expect(projectVisibleTaskHierarchy([...input].reverse()).map(t=>[t.id,t.displayId]).sort()).toEqual(view.map(t=>[t.id,t.displayId]).sort());
 });
 it('renumbers missing assigned labels and descendants in the same shared projection',()=>{
  const hidden=task({status:'archived'}), promoted=task({parentId:hidden.id,stage:2}), root=task({displayId:'?'}), child=task({parentId:root.id,stage:2,displayId:'?,a'});
  const view=projectVisibleTaskHierarchy([hidden,promoted,root,child]);
  expect(view.find(t=>t.id===root.id)?.displayId).not.toBe('?');
  expect(view.find(t=>t.id===child.id)?.displayId).toBe(view.find(t=>t.id===root.id)?.displayId+',a');
  expect(new Set(view.map(t=>t.displayId)).size).toBe(3);
  expect(root.displayId).toBe('?');expect(child.displayId).toBe('?,a');
 });
 it('projects large sibling sets without recursive traversal or label collisions',()=>{
  const parent=task({status:'archived'});
  const input=[parent,...Array.from({length:2000},(_,i)=>task({parentId:parent.id,stage:2,rank:i,displayId:'1,'+taskSiblingLabel(i)}))];
  const view=projectVisibleTaskHierarchy(input);
  expect(view).toHaveLength(2000);expect(new Set(view.map(value=>value.displayId)).size).toBe(2000);
  expect(view.every(value=>value.parentId===null&&value.stage===1)).toBe(true);
 });
 it('keeps a mixed forest reachable through repeated archive/restore permutations',()=>{
  const roots=Array.from({length:4},(_,i)=>task({rank:i,displayId:String(i+1)}));
  const input=[...roots];
  for(let i=0;i<72;i++){const parent=input[i%input.length];input.push(task({parentId:parent.id,stage:(parent.stage??0)+1,rank:i,displayId:parent.displayId+','+taskSiblingLabel(i),status:i%3===0?'completed':'active'}));}
  const bytes=JSON.stringify(input);
  for(let step=0;step<12;step++){
   const current=input.map((value,i)=>({...value,...(i%12===step?{status:'archived' as const}:i%13===step?{deletedAt:'2026-12-06'}:{})}));
   const view=projectVisibleTaskHierarchy(current),byId=new Map(view.map(value=>[value.id,value]));
   for(const value of view){expect(value.parentId===null||byId.has(value.parentId)).toBe(true);expect(value.content).toBe(input.find(source=>source.id===value.id)?.content);}
   expect(projectVisibleTaskHierarchy(input)).toEqual(input);
  }
  expect(JSON.stringify(input)).toBe(bytes);
 });
 it.each([Infinity,-Infinity,NaN,-1])('bounds invalid sibling label index %s', index=>{expect(taskSiblingLabel(index)).toBe('a');});
 it('terminates cycles and malformed parent chains without dangling edges',()=>{const a=task(),b=task({parentId:a.id});a.parentId=b.id;const c=task({parentId:'missing'});const view=projectVisibleTaskHierarchy([a,b,c]);expect(view.every(t=>t.parentId===null)).toBe(true);expect(collectTaskSubtreeIds([a,b,c],a.id).size).toBe(2);});
 it('bounds deep ancestry to 100 without recursion or changing raw bytes',()=>{const input:Task[]=[];for(let i=0;i<110;i++)input.push(task({parentId:input.at(-1)?.id??null,stage:i+1}));const raw=JSON.stringify(input);expect(projectVisibleTaskHierarchy(input)).toHaveLength(110);expect(JSON.stringify(input)).toBe(raw);expect(collectTaskSubtreeIds(input,input[0].id).size).toBe(101);});
});

describe('projection invariants (property fuzz)', () => {
  function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
  it('keeps unique labels and parent/child stage deltas across random archives', () => {
    const rand = rng(20261206);
    const violations: string[] = [];
    for (let round = 0; round < 120; round++) {
      const nodes: Task[] = [];
      const count = 2 + Math.floor(rand() * 9);
      for (let i = 0; i < count; i++) {
        const parent = i > 0 && rand() < 0.75 ? nodes[Math.floor(rand() * i)] : null;
        nodes.push(task({
          id: `r${round}-n${i}`,
          parentId: parent ? parent.id : null,
          stage: parent ? (parent.stage ?? 1) + 1 : 1,
          rank: i,
          displayId: parent ? `${parent.displayId},${taskSiblingLabel(i)}` : String(i + 1),
          status: rand() < 0.3 ? 'archived' : 'active',
          ...(rand() < 0.1 ? { deletedAt: '2026-12-06' } : {}),
        }));
      }
      const before = JSON.stringify(nodes);
      const view = projectVisibleTaskHierarchy(nodes);
      const ids = new Set<string>();
      for (const v of view) {
        if (ids.has(v.displayId)) violations.push(`round ${round}: duplicate label ${v.displayId}`);
        ids.add(v.displayId);
        if (v.parentId) {
          const parent = view.find(candidate => candidate.id === v.parentId);
          if (!parent) violations.push(`round ${round}: dangling parent ${v.id}`);
          else if (v.stage !== (parent.stage ?? 0) + 1) violations.push(`round ${round}: stage delta ${v.id} ${v.stage} vs ${parent.stage}`);
        }
      }
      if (JSON.stringify(nodes) !== before) violations.push(`round ${round}: canonical mutated`);
      const shuffled = [...nodes].sort(() => rand() - 0.5);
      const a = view.map(v => [v.id, v.displayId, v.stage, v.parentId]).sort();
      const b = projectVisibleTaskHierarchy(shuffled).map(v => [v.id, v.displayId, v.stage, v.parentId]).sort();
      if (JSON.stringify(a) !== JSON.stringify(b)) violations.push(`round ${round}: not order deterministic`);
    }
    expect(violations.slice(0, 8)).toEqual([]);
  });
});

describe('mixed hidden ancestry keeps parent/child stage deltas', () => {
  it('compresses stages against the visible parent, not by subtracting hidden count', () => {
    // A(1) > B(2, archived) > C(3) > D(4, archived) > E(5) > F(6)
    const a = task({ id: 'A', stage: 1, displayId: '1' });
    const b = task({ id: 'B', parentId: a.id, stage: 2, status: 'archived', displayId: '1,a' });
    const c = task({ id: 'C', parentId: b.id, stage: 3, displayId: '1,a,a' });
    const d = task({ id: 'D', parentId: c.id, stage: 4, status: 'archived', displayId: '1,a,a,a' });
    const e = task({ id: 'E', parentId: d.id, stage: 5, displayId: '1,a,a,a,a' });
    const f = task({ id: 'F', parentId: e.id, stage: 6, displayId: '1,a,a,a,a,a' });
    const view = projectVisibleTaskHierarchy([a, b, c, d, e, f]);
    const byId = new Map(view.map(value => [value.id, value]));
    expect(byId.get('C')).toMatchObject({ parentId: 'A', stage: 2 });
    expect(byId.get('E')).toMatchObject({ parentId: 'C', stage: 3 });
    expect(byId.get('F')).toMatchObject({ parentId: 'E', stage: 4 });
    for (const value of view) {
      if (!value.parentId) continue;
      expect(value.stage).toBe((byId.get(value.parentId)!.stage ?? 0) + 1);
    }
    expect(new Set(view.map(value => value.displayId)).size).toBe(view.length);
    // Restoring both hidden levels returns the original canonical topology.
    const restored = [a, { ...b, status: 'active' as const }, c, { ...d, status: 'active' as const }, e, f];
    expect(projectVisibleTaskHierarchy(restored)).toEqual(restored);
  });

  it('does not leave a child attached to a visible unassigned ancestor', () => {
    const floating = task({ id: 'P', stage: null, displayId: '?' });
    const hidden = task({ id: 'H', parentId: floating.id, stage: 2, status: 'archived', displayId: '1' });
    const child = task({ id: 'C', parentId: hidden.id, stage: 3, displayId: '1,a' });
    const [view] = projectVisibleTaskHierarchy([floating, hidden, child]).filter(value => value.id === 'C');
    expect(view.parentId).toBeNull();
    expect(view.stage).toBeGreaterThanOrEqual(1);
  });
});
