import {mergeToolDraft, type ToolSnapshot} from './toolDraft';

function table(): ToolSnapshot {
  const tools = Array.from({length: 15}, (_, i) => ({number: i + 1, name: '--', offset: 0}));
  const cutter = {name: '6mm flat', type: 'FLAT', diameterMm: 6, holderId: 'er32'};
  Object.assign(tools[2], cutter, {offset: 2.5});
  const segments = [{heightMm: 10, bottomDiameterMm: 20, topDiameterMm: 25}];
  return {tools, saved: {3: cutter}, holders: [{id: 'mine', name: 'Custom', segments}]};
}

test('[E221] [R266] stickout sync keeps the fresh offset and unrelated live edits', () => {
  const edited = table(), live = table();
  edited.tools[2].offset = -99;
  edited.tools[2].stickoutMm = edited.saved[3].stickoutMm = 30;
  live.tools[14].name = 'New drill';
  live.saved[15] = {name: 'New drill', diameterMm: 5};
  live.holders[0].name = 'Live holder';
  const result = mergeToolDraft(table(), edited, live, []);
  expect(result).toMatchObject({changed: [3], risk: [3], conflicts: [], holdersChanged: false});
  expect(result.merged.tools[2]).toMatchObject({offset: 2.5, stickoutMm: 30});
  expect(result.merged.tools[14]).toEqual(live.tools[14]);
  expect(result.merged.saved).toEqual({...edited.saved, 15: live.saved[15]});
  expect(result.merged.holders).toEqual(live.holders);
  expect(live.tools[2].stickoutMm).toBeUndefined();
});

test('[E221] [R266] material, flutes and the generated name do not invalidate length', () => {
  const edited = table(), live = table();
  live.saved[3] = {holderId: 'er32', diameterMm: 6, type: 'FLAT', name: '6mm flat'};
  const fields = {material: 'HSS', flutes: 2, name: '6mm flat 2FL'};
  Object.assign(edited.tools[2], fields);
  Object.assign(edited.saved[3], fields);
  expect(mergeToolDraft(table(), edited, live, [])).toMatchObject({changed: [3], risk: [], conflicts: []});
  expect(mergeToolDraft(table(), edited, edited, [])).toMatchObject({changed: [], risk: [], conflicts: []});
});

test('[E221] [R266] a concurrent offset, name or saved change blocks only that slot', () => {
  const offset = table(), renamed = table(), saved = table();
  offset.tools[2].offset++;
  renamed.tools[2].name = 'New cutter';
  saved.saved[3].material = 'Carbide';
  for (const live of [offset, renamed, saved]) {
    const edited = table();
    edited.tools[2].diameterMm = edited.saved[3].diameterMm = 8;
    edited.tools[0].diameterMm = 4;
    const result = mergeToolDraft(table(), edited, live, []);
    expect(result).toMatchObject({changed: [1], risk: [1], conflicts: ['T3']});
    expect(result.merged.tools[2]).toEqual(live.tools[2]);
    expect(result.merged.saved).toEqual(live.saved);
  }
});

test('[R266] clearing or replacing the same cutter zeros its offset; empty slots stay untouched', () => {
  const edited = table();
  edited.tools[0].name = 'Ball';
  const result = mergeToolDraft(table(), edited, table(), [1, 3]);
  expect(result).toMatchObject({changed: [1, 3], risk: [1, 3], conflicts: []});
  expect(result.merged.tools[2].offset).toBe(0);
  edited.tools[2] = {number: 3, name: '--', offset: 2.5};
  delete edited.saved[3];
  const clear = mergeToolDraft(table(), edited, table(), [1, 3]);
  expect(clear.merged.saved).toEqual({});
  expect(clear.merged.tools[2]).toEqual({number: 3, name: '--', offset: 0});
  expect(clear.risk).toEqual([1, 3]);
});

test('[R266] only physical holder changes put mounted tools at risk', () => {
  const base = table(), edited = table();
  for (const s of [base, edited]) s.tools[2].holderId = s.saved[3].holderId = 'mine';
  edited.holders[0].name = 'Polished';
  edited.holders[0].segments[0].finish = 'steel';
  expect(mergeToolDraft(base, edited, base, [])).toMatchObject({holdersChanged: true, changed: [], risk: []});
  edited.holders[0].segments[0].topDiameterMm++;
  expect(mergeToolDraft(base, edited, base, [])).toMatchObject({holdersChanged: true, changed: [], risk: [3]});
});

test('[R266] merge holder additions and assignments by ID, preserving independent live additions', () => {
  const edited = table(), live = table();
  edited.holders.unshift({...edited.holders[0], id: 'draft'});
  live.holders.push({...live.holders[0], id: 'other'});
  edited.tools[2].holderId = edited.saved[3].holderId = 'draft';
  const result = mergeToolDraft(table(), edited, live, []);
  expect(result).toMatchObject({changed: [3], risk: [3], conflicts: [], holdersChanged: true});
  expect(result.merged.holders.map(h => h.id).sort()).toEqual(['draft', 'mine', 'other']);
  expect(result.merged.saved[3].holderId).toBe('draft');
});

test('[R266] do not assign a deleted or conflicting custom profile', () => {
  const edited = table(), live = table();
  edited.tools[2].holderId = edited.saved[3].holderId = 'mine';
  live.holders = [];
  expect(mergeToolDraft(table(), edited, live, [])).toMatchObject({merged: live, conflicts: ['T3']});
  live.holders = table().holders;
  live.holders[0].name = 'Live';
  edited.holders[0].name = 'Offline';
  expect(mergeToolDraft(table(), edited, live, [])).toMatchObject({
    merged: live, changed: [], risk: [], holdersChanged: false, conflicts: ['holder mine', 'T3'],
  });
});

test('[R266] deletion never strands a new live or saved holder reference', () => {
  const edited = table(), live = table();
  edited.holders = [];
  expect(mergeToolDraft(table(), edited, live, [])).toMatchObject({merged: edited, holdersChanged: true});
  live.saved[2] = {name: 'Drill', holderId: 'mine'};
  expect(mergeToolDraft(table(), edited, live, [])).toMatchObject({merged: live, conflicts: ['holder mine']});
  delete live.saved[2];
  live.tools[1].holderId = 'mine';
  expect(mergeToolDraft(table(), edited, live, [])).toMatchObject({merged: live, conflicts: ['holder mine']});
});
