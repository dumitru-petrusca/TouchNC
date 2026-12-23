import {cloneHolder, type ToolHolder} from './toolHolders';
import type {ToolEntry, ToolParams} from './tools';

export interface ToolSnapshot {
  tools: ToolEntry[]; // T1 at index 0; no reference Z
  saved: Record<number, ToolParams & {name: string}>;
  holders: ToolHolder[]; // the complete holder library ([R286])
  /** Set on snapshots whose `holders` is the complete library; older caches hold custom holders only. */
  holderLibrary?: boolean;
}

// Snapshots contain plain records and ordered segment arrays. Ignore key order and omitted undefineds.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return Object.keys({...a, ...b}).every(k => same(Reflect.get(a, k), Reflect.get(b, k)));
}

function sameSlot(a: ToolSnapshot, b: ToolSnapshot, n: number): boolean {
  const {offset: _a, ...left} = a.tools[n - 1];
  const {offset: _b, ...right} = b.tools[n - 1];
  return same(left, right) && same(a.saved[n], b.saved[n]);
}

function geometry(p: ToolParams = {}) {
  return [p.type, p.diameterMm, p.fluteLengthMm, p.shankDiameterMm, p.cornerRadiusMm,
    p.tipAngleDeg, p.taperAngleDeg, p.stickoutMm, p.holderId];
}

function dimensions(h?: ToolHolder) {
  return h?.segments.map(s => [s.heightMm, s.bottomDiameterMm, s.topDiameterMm]);
}

/** [R266] Merge only the draft's edits onto the freshly read table. Never replay a draft offset. */
export function mergeToolDraft(base: ToolSnapshot, edited: ToolSnapshot, live: ToolSnapshot,
    replaced: readonly number[]) {
  const conflicts: string[] = [], changed: number[] = [], risk: number[] = [];
  const byId = (s: ToolSnapshot) => new Map(s.holders.map(h => [h.id, h]));
  const original = byId(base), draft = byId(edited), current = byId(live);
  const holders = new Map(current);
  const tools = live.tools.map(t => ({...t}));
  const saved = Object.fromEntries(Object.entries(live.saved).map(([n, rec]) => [n, {...rec}]));
  let holdersChanged = false;

  // Resolve additions and edits before assignments. Deletions must wait for the final references.
  for (const [id, h] of draft) {
    if (same(h, original.get(id)) || same(h, current.get(id))) continue;
    if (!same(original.get(id), current.get(id))) {
      conflicts.push(`holder ${id}`);
      continue;
    }
    holders.set(id, h);
    holdersChanged = true;
  }

  for (const tool of edited.tools) {
    const n = tool.number, prior = base.tools[n - 1], fresh = live.tools[n - 1];
    // Even an unnamed slot can have a measured length. The caller omits empty, unmeasured slots.
    const replace = replaced.includes(n);
    if (!replace && sameSlot(base, edited, n)) continue;
    // An ID missing from the draft library means "no holder" ([R286]), not a stale holder.
    const staleHolder = [tool.holderId, edited.saved[n]?.holderId].some(id =>
      id && draft.has(id) && !same(draft.get(id), holders.get(id)));
    const matches = sameSlot(edited, live, n);
    if (prior.offset !== fresh.offset || staleHolder || (!matches && !sameSlot(base, live, n))) {
      conflicts.push(`T${n}`);
      continue;
    }
    if (matches && !replace) continue;
    tools[n - 1] = {...tool, offset: replace ? 0 : fresh.offset};
    if (edited.saved[n]) saved[n] = {...edited.saved[n]};
    else delete saved[n];
    changed.push(n);
  }

  for (const [id, h] of original) {
    if (draft.has(id) || !current.has(id)) continue;
    if (!same(h, current.get(id)) || tools.some(t => t.holderId === id || saved[t.number]?.holderId === id)) {
      conflicts.push(`holder ${id}`);
      continue;
    }
    holders.delete(id);
    holdersChanged = true;
  }

  for (const t of tools) {
    const n = t.number, id = t.holderId;
    const cutterChanged = changed.includes(n) && (replaced.includes(n) ||
        !same(geometry(t), geometry(live.tools[n - 1])) || !same(geometry(saved[n]), geometry(live.saved[n])));
    const holderChanged = id && !same(dimensions(current.get(id)), dimensions(holders.get(id)));
    if (cutterChanged || holderChanged) risk.push(n);
  }
  const merged: ToolSnapshot = {tools, saved, holders: Array.from(holders.values(), cloneHolder), holderLibrary: true};
  return {merged, conflicts, changed, risk, holdersChanged};
}
