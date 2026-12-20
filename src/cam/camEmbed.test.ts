import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {addOperation, emptyPlan, MachiningPlan, PlanEnvironment, setSetup, setStock} from './machiningPlan';
import {
  buildCamDocument, embedCamDocument, embeddedToolsFor, matchEmbeddedTools, planToolImport, readEmbeddedPlan,
  renumberPlanTools, sameToolGeometry, ToolTableView,
} from './camEmbed';
import {embedCamBlock, stripCamBlock} from './stepCamBlock';
import type {ToolParams} from '../machine/tools';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const ROUNDED_BYTES = new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step')));
let model: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  model = buildStepModel(occt.ReadStepFile(ROUNDED_BYTES, {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
});

/** A fake tool table: slot -> {name, params}. */
function table(slots: Record<number, { name: string } & ToolParams>): ToolTableView {
  return {
    isEmpty: n => !slots[n],
    name: n => slots[n]?.name ?? '',
    params: n => {
      const {name: _n, ...p} = slots[n] ?? {name: ''};
      return p;
    },
  };
}

const env = (): PlanEnvironment => ({
  model,
  toolName: n => (n == 1 ? '6mm flat 3FL' : n == 3 ? '6mm ball 2FL' : undefined),
  toolType: name => (/ball/i.test(name) ? 'BALL' : 'FLAT'),
  toolParams: n => (n == 1 ? {type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3}
      : n == 3 ? {type: 'BALL', diameterMm: 6, flutes: 2} : undefined),
});

function samplePlan(): MachiningPlan {
  const s = setStock(emptyPlan(model), {shape: 'tube', diameterMm: 40, innerDiameterMm: 20, heightMm: 15}, env());
  if (!s.ok) throw new Error(s.error);
  const s2 = setSetup(s.plan, {name: 'Setup 2', wcs: 'G55'}, env());
  if (!s2.ok) throw new Error(s2.error);
  let plan = s2.plan;
  for (const args of [
    {type: 'contour', name: 'Outer contour', setup: 'Setup 1', toolNumber: 1, faceIds: [6], edgeIds: [1, 2], depthMm: 10, stepdownMm: 2},
    {type: 'pocket', name: 'Ball pocket', toolNumber: 3, faceIds: [5], setup: 'Setup 2'},
    {type: 'contour', name: 'Again T1', setup: 'Setup 1', toolNumber: 1, faceIds: [4]},
  ]) {
    const r = addOperation(plan, args, env());
    if (!r.ok) throw new Error(r.error);
    plan = r.plan;
  }
  return plan;
}

const TABLE = table({
  1: {name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3, material: 'Carbide'},
  3: {name: '6mm ball 2FL', type: 'BALL', diameterMm: 6, flutes: 2},
});

describe('CAM plan embedded in the STEP file (camEmbed.ts)', () => {
  test('[R138] [C7] a legacy embedded document carries the plan, active setup and full tool geometry and restores identically', () => {
    const plan = samplePlan();
    const tools = embeddedToolsFor(plan, TABLE);
    expect(tools).toEqual([
      {number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3, material: 'Carbide'},
      {number: 3, name: '6mm ball 2FL', type: 'BALL', diameterMm: 6, flutes: 2},
    ]);
    const bytes = embedCamDocument(ROUNDED_BYTES, buildCamDocument(plan, 'Setup 2', 'rounded-cube.step', tools));
    expect(stripCamBlock(bytes)).toEqual(ROUNDED_BYTES);
    const read = readEmbeddedPlan(bytes, model);
    expect(read.status).toBe('ok');
    if (read.status != 'ok') return;
    expect(read.plan).toEqual(plan);
    expect(read.activeSetupName).toBe('Setup 2');
    expect(read.tools).toEqual(tools);
    expect(readEmbeddedPlan(ROUNDED_BYTES, model)).toEqual({status: 'none'});
  });

  test('[R240] [R139] a slot the table no longer holds is saved from the plan\'s own copy of the tool', () => {
    const plan = samplePlan();
    const tools = embeddedToolsFor(plan, table({1: {name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6}}));
    expect(tools[1]).toMatchObject({number: 3, name: '6mm ball 2FL', type: 'BALL', diameterMm: 6});
  });

  test('[E74] [R138] malformed blocks are reported invalid; invalid IDs inside a valid block are dropped like [R120]', () => {
    const doc = buildCamDocument(samplePlan(), 'Setup 1', 'rounded-cube.step', []);
    const good = JSON.stringify(doc);
    const cases: [string, string][] = [
      [good.slice(0, good.length - 20), 'bad JSON'],
      [JSON.stringify({...doc, format: 'other'}), 'wrong format'],
      [JSON.stringify({...doc, version: 2}), 'wrong format'],
      [JSON.stringify({...doc, plan: {...doc.plan, setups: []}}), 'no valid setup'],
      ['[1,2]', 'not an object'],
    ];
    for (const [json, reason] of cases) {
      const r = readEmbeddedPlan(embedCamBlock(ROUNDED_BYTES, json), model);
      expect(r.status).toBe('invalid');
      expect(r.status == 'invalid' && r.reason).toContain(reason);
    }
    const v2 = new Uint8Array(Buffer.from(Buffer.from(embedCamBlock(ROUNDED_BYTES, good)).toString('latin1').replace('TOUCHNC-CAM v1', 'TOUCHNC-CAM v2'), 'latin1'));
    expect(readEmbeddedPlan(v2, model)).toMatchObject({status: 'invalid', reason: 'unsupported version 2'});

    const dirty = {...doc, plan: {...doc.plan, operations: [...doc.plan.operations, {...doc.plan.operations[0], id: 99, faceIds: [6, 9999]}]},
      tools: [{number: 1, name: 'ok', type: 'FLAT'}, {number: 99, name: 'bad'}, {number: 2}]};
    const r = readEmbeddedPlan(embedCamBlock(ROUNDED_BYTES, JSON.stringify(dirty)), model);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    expect(r.plan.operations.at(-1)).toMatchObject({id: 99, faceIds: [6]});
    expect(r.tools).toEqual([{number: 1, name: 'ok', type: 'FLAT'}]);
  });

  test('[E75] [R139] matching: same geometry is used, empty slots are added, a different tool is a conflict offering a free unreserved slot', () => {
    const embedded = [
      {number: 1, name: 'Flat six', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3, material: 'HSS'},
      {number: 2, name: '12mm 90deg chamfer', type: 'CHAMFER', diameterMm: 12, tipAngleDeg: 90},
      {number: 3, name: '6mm ball 2FL', type: 'BALL', diameterMm: 6},
      {number: 4, name: '3mm drill', type: 'DRILL', diameterMm: 3},
    ];
    const t = table({
      1: {name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3, material: 'Carbide'},
      3: {name: '3mm drill', type: 'DRILL', diameterMm: 3},
      4: {name: 'Reference endmill', type: 'FLAT', diameterMm: 10},
    });
    const m = matchEmbeddedTools(embedded, t);
    expect(m.map(x => x.kind)).toEqual(['same', 'add', 'conflict', 'conflict']);
    // T5 and T6 are the lowest empty slots no embedded tool uses (T2 is reserved for the add)
    expect(m[2]).toMatchObject({freeSlot: 5, currentName: '3mm drill'});
    expect(m[3]).toMatchObject({freeSlot: 6});

    const use = planToolImport(m, new Map([[3, 'renumber'], [4, 'overwrite']]))!;
    expect(use.writes).toEqual([
      {slot: 2, name: '12mm 90deg chamfer', params: {type: 'CHAMFER', diameterMm: 12, tipAngleDeg: 90}},
      {slot: 5, name: '6mm ball 2FL', params: {type: 'BALL', diameterMm: 6}},
      {slot: 4, name: '3mm drill', params: {type: 'DRILL', diameterMm: 3}},
    ]);
    expect([...use.renumber]).toEqual([[3, 5]]);
    expect(planToolImport(m, new Map([[3, 'renumber'], [4, 'skip']]))).toBeUndefined();
    expect(planToolImport(m, new Map([[3, 'renumber']]))).toBeUndefined();  // unanswered: skipped

    const plan = renumberPlanTools(samplePlan(), use.renumber);
    expect(plan.operations.map(o => o.tool.number)).toEqual([1, 5, 1]);
    expect(plan.operations[1].tool.missing).toBe(false);

    // no free slot: renumbering is impossible
    const full: Record<number, { name: string } & ToolParams> = {};
    for (let n = 1; n <= 15; n++) full[n] = {name: `tool ${n}`, type: 'FLAT', diameterMm: n};
    const mf = matchEmbeddedTools([{number: 3, name: '6mm ball', type: 'BALL', diameterMm: 6}], table(full));
    expect(mf[0]).toMatchObject({kind: 'conflict'});
    expect(mf[0].kind == 'conflict' && mf[0].freeSlot).toBeUndefined();
  });

  test('[R139] tools are the same cutter when type, diameter, flute length, shank, corner radius, flutes and angles match', () => {
    const a = {type: 'BULL', diameterMm: 6, cornerRadiusMm: 0.5, flutes: 4};
    expect(sameToolGeometry(a, {...a, material: 'HSS'})).toBe(true);
    expect(sameToolGeometry(a, {...a, diameterMm: 6.00001})).toBe(true);
    expect(sameToolGeometry(a, {...a, cornerRadiusMm: 1})).toBe(false);
    expect(sameToolGeometry(a, {...a, flutes: undefined})).toBe(false);
    expect(sameToolGeometry(a, {...a, type: 'FLAT'})).toBe(false);
  });
});
