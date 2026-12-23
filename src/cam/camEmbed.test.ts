import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {addOperation, emptyPlan, MachiningPlan, PlanEnvironment, setSetup, setStock} from './machiningPlan';
import {
  bindPlanToToolTable, buildCamDocument, describeToolDiffs, effectiveShapeFamily, embedCamDocument,
  findClosestTableTool, matchModelTools, matchToolGeometry, ModelTool, modelToolsFor, readEmbeddedPlan,
  replaceModelToolWithTableSlot, sameToolGeometry, stripPlanForStorage, ToolTableView,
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

/** A fake global tool table: slot -> {name, measured?, ...params}. */
function table(slots: Record<number, { name: string, measured?: boolean } & ToolParams>): ToolTableView {
  return {
    isEmpty: n => !slots[n],
    name: n => slots[n]?.name ?? '',
    params: n => {
      const {name: _n, measured: _m, ...p} = slots[n] ?? {name: ''};
      return p;
    },
    isMeasured: n => Boolean(slots[n]?.measured),
  };
}

const env = (): PlanEnvironment => ({
  model,
  toolName: n => (n == 1 ? '6mm flat 3FL' : n == 3 ? '6mm ball 2FL' : undefined),
  toolType: name => (/ball/i.test(name) ? 'BALL' : 'FLAT'),
  toolParams: n => (n == 1
      ? {type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3, material: 'Carbide', holderId: 'er16', stickoutMm: 28}
      : n == 3 ? {type: 'BALL', diameterMm: 6, flutes: 2, holderId: 'er16', stickoutMm: 30} : undefined),
});

function samplePlan(): MachiningPlan {
  const s = setStock(emptyPlan(model), {shape: 'tube', diameterMm: 40, innerDiameterMm: 20, heightMm: 15}, env());
  if (!s.ok) throw new Error(s.error);
  const s2 = setSetup(s.plan, {name: 'Setup 2'}, env());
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

describe('Model-local tools and geometric matching (camEmbed.ts)', () => {
  test('[R138] [R240] [C7] model tools store cutting geometry only (no holder, stickout, or global slot) and round-trip cleanly', () => {
    const plan = samplePlan();
    const {plan: storedPlan, tools} = stripPlanForStorage(plan);
    expect(tools).toEqual([
      {number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3, material: 'Carbide'},
      {number: 2, name: '6mm ball 2FL', type: 'BALL', diameterMm: 6, flutes: 2},
    ]);
    // No holderId, stickoutMm, or global slot `number` is written to model tools or stored operations
    for (const t of tools) {
      expect('holderId' in t).toBe(false);
      expect('stickoutMm' in t).toBe(false);
    }
    expect(storedPlan.operations.map(o => o.tool.modelNumber)).toEqual([1, 2, 1]);
    for (const op of storedPlan.operations) {
      expect(op.tool.number).toBeUndefined();
      expect(op.tool.holderId).toBeUndefined();
      expect(op.tool.stickoutMm).toBeUndefined();
    }

    const bytes = embedCamDocument(ROUNDED_BYTES, buildCamDocument(plan, 'Setup 2', 'rounded-cube.step'));
    expect(stripCamBlock(bytes)).toEqual(ROUNDED_BYTES);
    const read = readEmbeddedPlan(bytes, model);
    expect(read.status).toBe('ok');
    if (read.status != 'ok') return;
    expect(read.activeSetupName).toBe('Setup 2');
    expect(read.tools).toEqual(tools);
    expect(read.plan.operations.map(o => o.tool.modelNumber)).toEqual([1, 2, 1]);
    expect(readEmbeddedPlan(ROUNDED_BYTES, model)).toEqual({status: 'none'});
  });

  test('[R240] [R139] model tools come solely from the plan\'s cutting geometry regardless of the current tool table', () => {
    const plan = samplePlan();
    const tools = modelToolsFor(plan);
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3});
    expect(tools[1]).toMatchObject({number: 2, name: '6mm ball 2FL', type: 'BALL', diameterMm: 6, flutes: 2});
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

    const dirty = {
      ...doc,
      plan: {...doc.plan, operations: [...doc.plan.operations, {...doc.plan.operations[0], id: 99, faceIds: [6, 9999]}]},
      tools: [{number: 1, name: 'ok', type: 'FLAT', holderId: 'er32', stickoutMm: 40}, {number: 0, name: 'bad'}, {number: 2}],
    };
    const r = readEmbeddedPlan(embedCamBlock(ROUNDED_BYTES, JSON.stringify(dirty)), model);
    expect(r.status).toBe('ok');
    if (r.status != 'ok') return;
    expect(r.plan.operations.at(-1)).toMatchObject({id: 99, faceIds: [6]});
    // Legacy holderId and stickoutMm are stripped on read
    expect(r.tools).toEqual([{number: 1, name: 'ok', type: 'FLAT'}]);
  });

  test('[E75] [R139] geometric matching maps model tools to any global slot, warns on partial geometry diffs, and offers free slots for missing tools', () => {
    const modelTools: ModelTool[] = [
      {number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3},
      {number: 2, name: '3mm drill', type: 'DRILL', diameterMm: 3},
      {number: 3, name: '6mm ball 2FL', type: 'BALL', diameterMm: 6, flutes: 2},
    ];
    const t = table({
      3: {name: 'Shop 6mm flat 4FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 20, flutes: 4, holderId: 'er16', stickoutMm: 30},
      7: {name: '6mm ball', type: 'BALL', diameterMm: 6, flutes: 2, measured: true, holderId: 'er16', stickoutMm: 25},
    });
    const m = matchModelTools(modelTools, t);
    expect(m.map(x => x.status)).toEqual(['partial', 'missing', 'exact']);
    // Model T1 -> global T3 (partial on FL and flutes)
    expect(m[0]).toMatchObject({status: 'partial', slot: 3, tableName: 'Shop 6mm flat 4FL'});
    expect(m[0].diffs).toEqual([
      {field: 'fluteLengthMm', modelValue: 15, tableValue: 20},
      {field: 'flutes', modelValue: 3, tableValue: 4},
    ]);
    expect(describeToolDiffs(m[0].diffs)).toBe('flute length 15 mm vs 20 mm; flutes 3 vs 4');
    // Model T2 -> missing, offered lowest free slot T1
    expect(m[1]).toMatchObject({status: 'missing', freeSlot: 1});
    // Model T3 -> exact match on global T7
    expect(m[2]).toMatchObject({status: 'exact', slot: 7, tableName: '6mm ball'});

    // No free slot when all 15 slots are occupied
    const full: Record<number, { name: string } & ToolParams> = {};
    for (let n = 1; n <= 15; n++) full[n] = {name: `tool ${n}`, type: 'FLAT', diameterMm: n};
    const mf = matchModelTools([{number: 1, name: '6mm ball', type: 'BALL', diameterMm: 6}], table(full));
    expect(mf[0]).toMatchObject({status: 'missing'});
    expect(mf[0].status == 'missing' && mf[0].freeSlot).toBeUndefined();
  });

  test('[E226] [R139] flat and partial-radius bullnose partial-match each other, but never match ball (full radius R = D/2); taper angle is exact', () => {
    // Shape family normalization: full radius R = D/2 is BALL, partial radius R < D/2 is FLAT_BULL
    expect(effectiveShapeFamily({type: 'FLAT', diameterMm: 6})).toBe('FLAT_BULL');
    expect(effectiveShapeFamily({type: 'BULL', diameterMm: 6, cornerRadiusMm: 0.5})).toBe('FLAT_BULL');
    expect(effectiveShapeFamily({type: 'BULL', diameterMm: 6, cornerRadiusMm: 3})).toBe('BALL');
    expect(effectiveShapeFamily({type: 'FLAT', diameterMm: 6, cornerRadiusMm: 3})).toBe('BALL');
    expect(effectiveShapeFamily({type: 'BALL', diameterMm: 6})).toBe('BALL');
    expect(effectiveShapeFamily({type: 'TAPER_BULL', diameterMm: 6, cornerRadiusMm: 3, taperAngleDeg: 5})).toBe('TAPER_BALL');
    expect(effectiveShapeFamily({type: 'TAPER_BULL', diameterMm: 6, cornerRadiusMm: 0.5, taperAngleDeg: 5})).toBe('TAPER_FLAT_BULL');

    const flat6: ModelTool = {number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6};
    const bull6r05: ModelTool = {number: 2, name: '6mm bull R0.5', type: 'BULL', diameterMm: 6, cornerRadiusMm: 0.5};
    const ball6: ModelTool = {number: 3, name: '6mm ball', type: 'BALL', diameterMm: 6};

    // FLAT vs BULL R0.5 -> partial match warning on corner radius
    expect(matchToolGeometry(flat6, '6mm bull R0.5', {type: 'BULL', diameterMm: 6, cornerRadiusMm: 0.5}))
        .toEqual([{field: 'cornerRadiusMm', modelValue: 0, tableValue: 0.5}]);
    // BULL R0.5 vs BULL R1.0 -> partial match warning on corner radius
    expect(matchToolGeometry(bull6r05, '6mm bull R1', {type: 'BULL', diameterMm: 6, cornerRadiusMm: 1}))
        .toEqual([{field: 'cornerRadiusMm', modelValue: 0.5, tableValue: 1}]);
    // FLAT or BULL R0.5 vs BALL or BULL R3 (full radius) -> NO match at all!
    expect(matchToolGeometry(flat6, '6mm ball', {type: 'BALL', diameterMm: 6})).toBeUndefined();
    expect(matchToolGeometry(bull6r05, '6mm ball', {type: 'BALL', diameterMm: 6})).toBeUndefined();
    expect(matchToolGeometry(bull6r05, '6mm bull R3', {type: 'BULL', diameterMm: 6, cornerRadiusMm: 3})).toBeUndefined();
    expect(matchToolGeometry(ball6, '6mm bull R0.5', {type: 'BULL', diameterMm: 6, cornerRadiusMm: 0.5})).toBeUndefined();
    // BALL vs BULL R3 (full radius) -> exact match!
    expect(matchToolGeometry(ball6, '6mm bull R3', {type: 'BULL', diameterMm: 6, cornerRadiusMm: 3})).toEqual([]);

    // Taper angle must match exactly
    const taper5: ModelTool = {number: 4, name: '6mm taper 5deg', type: 'TAPER_FLAT', diameterMm: 6, taperAngleDeg: 5};
    expect(matchToolGeometry(taper5, '6mm taper 5deg', {type: 'TAPER_FLAT', diameterMm: 6, taperAngleDeg: 5})).toEqual([]);
    expect(matchToolGeometry(taper5, '6mm taper 3deg', {type: 'TAPER_FLAT', diameterMm: 6, taperAngleDeg: 3})).toBeUndefined();
    expect(matchToolGeometry(taper5, '6mm flat', {type: 'TAPER_FLAT', diameterMm: 6})).toBeUndefined();

    // Shank diameter partial match
    const woodruff: ModelTool = {number: 5, name: '12mm woodruff 4mm', type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6};
    expect(matchToolGeometry(woodruff, '12mm woodruff 4mm', {type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 8}))
        .toEqual([{field: 'shankDiameterMm', modelValue: 6, tableValue: 8}]);
  });

  test('[R139] [R268] ranking prefers exact > fewer diffs > longer flute length > measured > lowest slot, and binding pulls global holder without mutating model geometry', () => {
    const plan = samplePlan();
    // Table has two partial matches (T1 short flute, T2 long flute) and one exact measured match at T5
    const tPartial = table({
      1: {name: 'Short 6mm flat', type: 'FLAT', diameterMm: 6, fluteLengthMm: 10, flutes: 3, holderId: 'er11', stickoutMm: 20},
      2: {name: 'Long 6mm flat', type: 'FLAT', diameterMm: 6, fluteLengthMm: 22, flutes: 3, holderId: 'er16', stickoutMm: 32},
    });
    const bound1 = bindPlanToToolTable(plan, tPartial);
    // Op 1 prefers T2 (longer flute 22 >= 15) over T1 (shorter flute 10 < 15)
    expect(bound1.plan.operations[0].tool).toMatchObject({
      modelNumber: 1,
      number: 2,
      matchStatus: 'partial',
      fluteLengthMm: 15,  // model geometry stays immutable!
      holderId: 'er16',
      stickoutMm: 32,
      boundName: 'Long 6mm flat',
    });
    expect(bound1.plan.operations[1].tool).toMatchObject({
      modelNumber: 2,
      missing: true,
      matchStatus: 'missing',
    });
    expect(bound1.plan.operations[1].tool.number).toBeUndefined();
    expect(bound1.plan.operations[1].tool.holderId).toBeUndefined();

    // Now re-bind the ALREADY BOUND plan against a new table that has an exact match at T5 (measured) and T4 (unmeasured)
    const tExact = table({
      4: {name: 'Exact unmeasured', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3, measured: false, holderId: 'er20', stickoutMm: 25},
      5: {name: 'Exact measured', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3, measured: true, holderId: 'tg100', stickoutMm: 35},
    });
    const bound2 = bindPlanToToolTable(bound1.plan, tExact);
    // Because model fluteLengthMm remained 15 (not overwritten by T2's 22), it now matches exact measured T5!
    expect(bound2.plan.operations[0].tool).toMatchObject({
      modelNumber: 1,
      number: 5,
      matchStatus: 'exact',
      fluteLengthMm: 15,
      holderId: 'tg100',
      stickoutMm: 35,
      boundName: 'Exact measured',
    });
  });

  test('[R139] sameToolGeometry compares full cutting geometry ignoring material and holder setup', () => {
    const a = {type: 'BULL', diameterMm: 6, cornerRadiusMm: 0.5, flutes: 4};
    expect(sameToolGeometry(a, {...a, material: 'HSS', holderId: 'er16', stickoutMm: 30})).toBe(true);
    expect(sameToolGeometry(a, {...a, diameterMm: 6.00001})).toBe(true);
    expect(sameToolGeometry(a, {...a, cornerRadiusMm: 1})).toBe(false);
    expect(sameToolGeometry(a, {...a, flutes: undefined})).toBe(false);
    expect(sameToolGeometry(a, {...a, type: 'FLAT'})).toBe(false);
  });

  test('[R139] [M62] findClosestTableTool picks nearest compatible tool and replaceModelToolWithTableSlot rebinds cleanly', () => {
    const t = table({
      1: {name: '6.35mm flat 2FL', type: 'FLAT', diameterMm: 6.35, fluteLengthMm: 19, flutes: 2, holderId: 'er16', stickoutMm: 30},
      2: {name: '3.175mm flat 3FL', type: 'FLAT', diameterMm: 3.175, fluteLengthMm: 12.7, flutes: 3},
      3: {name: '6mm ball 2FL', type: 'BALL', diameterMm: 6, fluteLengthMm: 15, flutes: 2},
      4: {name: '6.7mm v 90deg', type: 'V', diameterMm: 6.7, tipAngleDeg: 90},
    });
    // Missing 6mm flat picks 6.35mm flat (T1), never 6mm ball (T3)
    const mFlat: ModelTool = {number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15, flutes: 3};
    expect(findClosestTableTool(mFlat, t)).toMatchObject({slot: 1, tableName: '6.35mm flat 2FL'});

    // Missing 4mm flat picks 3.175mm flat (T2, diff 0.825) over 6.35mm flat (T1, diff 2.35)
    const mSmallFlat: ModelTool = {number: 2, name: '4mm flat', type: 'FLAT', diameterMm: 4};
    expect(findClosestTableTool(mSmallFlat, t)).toMatchObject({slot: 2, tableName: '3.175mm flat 3FL'});

    // Missing 10mm 90deg chamfer matches compatible pointed V 90deg (T4)
    const mChamfer: ModelTool = {number: 3, name: '10mm chamfer', type: 'CHAMFER', diameterMm: 10, tipAngleDeg: 90};
    expect(findClosestTableTool(mChamfer, t)).toMatchObject({slot: 4, tableName: '6.7mm v 90deg'});

    // Missing 5mm drill has no compatible drill in the table
    const mDrill: ModelTool = {number: 4, name: '5mm drill', type: 'DRILL', diameterMm: 5};
    expect(findClosestTableTool(mDrill, t)).toBeUndefined();

    // Replacing model tool in a plan copies cutting geometry (never holderId/stickoutMm) and re-binds exact to T1
    const plan = samplePlan();
    const initial = bindPlanToToolTable(plan, t);
    expect(initial.matches[0]).toMatchObject({status: 'missing', closest: {slot: 1, tableName: '6.35mm flat 2FL'}});
    const replaced = replaceModelToolWithTableSlot(initial.plan, 1, '6.35mm flat 2FL', t.params(1));
    expect(replaced.operations[0].tool.holderId).toBeUndefined();
    expect(replaced.operations[0].tool.stickoutMm).toBeUndefined();
    const rebound = bindPlanToToolTable(replaced, t);
    expect(rebound.plan.operations[0].tool).toMatchObject({
      number: 1,
      matchStatus: 'exact',
      diameterMm: 6.35,
      holderId: 'er16',
      stickoutMm: 30,
    });
  });

  test('[E250] [R139] [R283] PROBE slots are excluded from CAM matching, closest-tool replacement, and free-slot creation', () => {
    const t = table({
      1: {name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 18, flutes: 3},
      15: {name: '2mm probe', type: 'PROBE', diameterMm: 2},
    });
    const ball2: ModelTool = {number: 1, name: '2mm ball', type: 'BALL', diameterMm: 2};
    const probeModel: ModelTool = {number: 2, name: '2mm probe', type: 'PROBE', diameterMm: 2};
    expect(matchToolGeometry(ball2, '2mm probe', t.params(15))).toBeUndefined();
    expect(matchToolGeometry(probeModel, '2mm probe', t.params(15))).toBeUndefined();
    expect(findClosestTableTool(ball2, t)).toBeUndefined();

    const matches = matchModelTools([ball2], t);
    expect(matches[0]).toMatchObject({status: 'missing', freeSlot: 2});
    expect(matches[0].status == 'missing' && matches[0].closest).toBeUndefined();
  });
});
