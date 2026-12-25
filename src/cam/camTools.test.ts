jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));

import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {
  applyCamWriteAction, buildCamContextSummary, CAM_TOOL_DECLARATIONS, CamAgentContext, describeCamToolActivity,
  describeCamToolUsage, executeCamTool, executeEditModel, prepareCamWriteTool, toolTypeFromName,
} from './camTools';
import {ModelEdit, withEdit, withoutEdit} from '../step/modelEdits';
import {sendCommandAndGetStatus} from '../http/http';
import {emptyPlan} from './machiningPlan';
import {deleteToolHolder, saveToolHolder, tools} from '../machine/tools';
import {currentState} from '../machine/machine';
import {currentModal} from '../machine/modal';
import {CAM_SYSTEM_PROMPT} from './camAgent';

const sendMock = sendCommandAndGetStatus as jest.Mock;

function setTable(entries: Record<number, string>) {
  for (let n = 1; n <= 15; n++) {
    tools[n].name = entries[n] ?? '--';
    tools[n].offset = 0;
    delete tools[n].type;
    delete tools[n].diameterMm;
    delete tools[n].fluteLengthMm;
    delete tools[n].shankDiameterMm;
    delete tools[n].cornerRadiusMm;
    delete tools[n].flutes;
    delete tools[n].tipAngleDeg;
    delete tools[n].taperAngleDeg;
    delete tools[n].material;
    delete tools[n].stickoutMm;
    delete tools[n].holderId;
  }
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

const TESTDATA = path.join(__dirname, '../step/testdata');
let cubeModel: StepModel;
let roundedModel: StepModel;
let plateModel: StepModel;
let splitModel: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  const load = (file: string) => buildStepModel(
      occt.ReadStepFile(new Uint8Array(fs.readFileSync(path.join(TESTDATA, file))), {linearUnit: 'millimeter'}),
      file,
      'local',
  );
  cubeModel = load('cube-10x10.stp');
  roundedModel = load('rounded-cube.step');
  plateModel = load('plate-hole-boss.step');
  splitModel = load('split-cylinders.step');
});

function makeCtx(model?: StepModel) {
  let selectedFaceIds: number[] = [];
  let selectedEdgeIds: number[] = [];
  const partVisible = model ? model.parts.map(() => true) : [];
  let showEdges = true;
  let showAxes = true;
  const viewCalls: any[] = [];
  const captureCalls: any[] = [];

  const ctx: CamAgentContext = {
    model,
    get selectedFaceIds() { return selectedFaceIds; },
    get selectedEdgeIds() { return selectedEdgeIds; },
    partVisible,
    get showEdges() { return showEdges; },
    get showAxes() { return showAxes; },
    selectFaces(ids, mode) {
      if (mode == 'add') selectedFaceIds = [...new Set([...selectedFaceIds, ...ids])];
      else if (mode == 'remove') selectedFaceIds = selectedFaceIds.filter(x => !ids.includes(x));
      else selectedFaceIds = [...new Set(ids)];
      return selectedFaceIds;
    },
    selectEdges(ids, mode) {
      if (mode == 'add') selectedEdgeIds = [...new Set([...selectedEdgeIds, ...ids])];
      else if (mode == 'remove') selectedEdgeIds = selectedEdgeIds.filter(x => !ids.includes(x));
      else selectedEdgeIds = [...new Set(ids)];
      return selectedEdgeIds;
    },
    clearSelection() {
      selectedFaceIds = [];
      selectedEdgeIds = [];
    },
    setView(opts) {
      if (opts.showEdges != undefined) showEdges = opts.showEdges;
      if (opts.showAxes != undefined) showAxes = opts.showAxes;
      if (opts.partVisibility) {
        opts.partVisibility.forEach(p => { partVisible[p.partIndex] = p.visible; });
      }
      viewCalls.push(opts);
    },
    captureViewport: view => {
      captureCalls.push(view);
      return 'iVBORw0KGgoAAAANSUhEUg==';
    },
    plan: emptyPlan(),
    commitPlan(p) { ctx.plan = p; },
  };
  return {ctx, viewCalls, captureCalls};
}

describe('CAM internal tools (camTools.ts)', () => {
  test('[E39] [R101] lists, inspects, and selects cylindrical faces and circular edges on rounded-cube.step', () => {
    expect(CAM_TOOL_DECLARATIONS).toHaveLength(33);
    const {ctx, viewCalls, captureCalls} = makeCtx(roundedModel);

    const summary = executeCamTool('get_model_summary', {}, ctx);
    expect(summary.data.totalFaces).toBe(7);

    // [R271] suggest_feeds_speeds interpolates from machine reference cuts
    const fs = executeCamTool('suggest_feeds_speeds', {type: 'FLAT', diameterMm: 8, flutes: 2, material: 'Aluminum (6061)'}, ctx);
    expect(fs.isError).toBeFalsy();
    expect(fs.data.spindleRpm).toBeGreaterThan(3000);
    expect(fs.data.spindleRpm).toBeLessThan(5000);
    expect(fs.data.feedMmPerMin).toBeGreaterThan(0);
    expect(summary.data.totalEdges).toBe(15);

    const cylFaces = executeCamTool('list_faces', {surfaceType: 'cylindrical'}, ctx);
    expect(cylFaces.data.totalMatching).toBe(1);
    const filletId = (cylFaces.data.faces as any[])[0].id;
    expect((cylFaces.data.faces as any[])[0].radiusMm).toBeCloseTo(5, 1);

    const faceDetail = executeCamTool('get_face_details', {faceIds: [filletId]}, ctx);
    expect((faceDetail.data.faces as any[])[0].edgeIds).toHaveLength(4);

    const circEdges = executeCamTool('list_edges', {kind: 'circular'}, ctx);
    expect(circEdges.data.totalMatching).toBe(2);
    const circEdgeIds = (circEdges.data.edges as any[]).map(e => e.id);
    expect((circEdges.data.edges as any[])[0].radiusMm).toBeCloseTo(5, 1);

    const edgeDetail = executeCamTool('get_edge_details', {edgeIds: [circEdgeIds[0]]}, ctx);
    expect((edgeDetail.data.edges as any[])[0].lengthMm).toBeCloseTo(7.85, 1);

    const selF = executeCamTool('select_faces', {faceIds: [filletId], focus: true}, ctx);
    expect(selF.data.selectedFaceIds).toEqual([filletId]);
    expect(ctx.selectedFaceIds).toEqual([filletId]);

    const selE = executeCamTool('select_edges', {edgeIds: circEdgeIds, mode: 'replace'}, ctx);
    expect(selE.data.selectedEdgeIds).toEqual(circEdgeIds);
    expect(ctx.selectedEdgeIds).toEqual(circEdgeIds);

    const snap = executeCamTool('capture_viewport', {view: 'iso'}, ctx);
    expect(snap.imagePngBase64).toBe('iVBORw0KGgoAAAANSUhEUg==');
    expect(captureCalls).toEqual(['iso']);
    expect(viewCalls).toEqual([]);  // capture_viewport never moves the user's on-screen view

    executeCamTool('clear_selection', {}, ctx);
    expect(ctx.selectedFaceIds).toEqual([]);
    expect(ctx.selectedEdgeIds).toEqual([]);
  });

  test('[E40] [R101] measures 10 mm and 180 deg between opposite faces of Cube 10x10.stp and rejects out-of-range IDs', () => {
    const {ctx} = makeCtx(cubeModel);
    const topFaces = executeCamTool('list_faces', {normalAxis: '+Z'}, ctx).data.faces as any[];
    const botFaces = executeCamTool('list_faces', {normalAxis: '-Z'}, ctx).data.faces as any[];
    expect(topFaces).toHaveLength(1);
    expect(botFaces).toHaveLength(1);

    const m = executeCamTool('measure_distance', {
      fromKind: 'face',
      fromId: topFaces[0].id,
      toKind: 'face',
      toId: botFaces[0].id,
    }, ctx);
    expect(m.isError).toBeFalsy();
    expect(m.data.minDistanceMm).toBeCloseTo(10, 2);
    expect(m.data.angleDeg).toBeCloseTo(180, 1);

    const badEdge = executeCamTool('select_edges', {edgeIds: [999]}, ctx);
    expect(badEdge.isError).toBe(true);
    expect(String(badEdge.data.error)).toContain('out of range');
    expect(ctx.selectedEdgeIds).toEqual([]);
  });

  test('[R102] returns structured errors when no STEP model is loaded and never leaks secrets', () => {
    const {ctx} = makeCtx(undefined);
    expect(executeCamTool('get_model_summary', {}, ctx).data.loaded).toBe(false);
    expect(executeCamTool('list_faces', {}, ctx).isError).toBe(true);
    expect(executeCamTool('select_faces', {faceIds: [1]}, ctx).isError).toBe(true);
    expect(executeCamTool('select_edges', {edgeIds: [1]}, ctx).isError).toBe(true);
    expect(executeCamTool('capture_viewport', {}, ctx).isError).toBe(true);

    const machine = executeCamTool('get_machine_context', {}, ctx);
    expect(JSON.stringify(machine.data)).not.toContain('apiKey');
    expect(buildCamContextSummary(ctx)).toContain('Loaded STEP model: none');
    expect(describeCamToolUsage('select_edges', {edgeIds: [1, 2]})).toBe('Selected 2 edges');
  });

  test('[E121] [R110] [R112] agent output names no work offset other than G54, even with the controller left in G55', () => {
    currentModal.wcs = 'G55';
    try {
      const {ctx} = makeCtx(roundedModel);
      const machine = executeCamTool('get_machine_context', {}, ctx);
      expect(machine.data).not.toHaveProperty('wcs');
      const s2 = executeCamTool('set_setup', {name: 'Setup 2', upAxis: '-Z', wcs: 'G56'}, ctx);
      expect(s2.isError).toBeFalsy();
      for (const out of [machine.data, s2.data, executeCamTool('get_setups', {}, ctx).data, executeCamTool('get_plan', {}, ctx).data]) {
        expect(JSON.stringify(out)).not.toMatch(/"wcs"|G5[4-9]/);
      }
      expect(buildCamContextSummary(ctx)).not.toMatch(/G5[4-9]/);
      // the tool descriptions and the system prompt mention G54 only
      expect(JSON.stringify(CAM_TOOL_DECLARATIONS)).not.toMatch(/G5[5-9]/);
      expect(CAM_SYSTEM_PROMPT).toContain('G54');
      expect(CAM_SYSTEM_PROMPT).not.toMatch(/G5[5-9]/);
    } finally {
      currentModal.wcs = 'G54';
    }
  });
});

describe('CAM tool-table tools (camTools.ts)', () => {
  beforeEach(() => {
    sendMock.mockClear();
    currentState.name = 'Idle';
    localStorage.clear();
  });

  test('[E42] [R104] get_tool_table reports names, parsed diameters/types, offsets and empty slots', () => {
    setTable({1: '6mm flat 3FL'});
    tools[1].offset = 0;
    const out = executeCamTool('get_tool_table', {}, {} as CamAgentContext).data as any;
    expect(out.slots).toHaveLength(15);
    expect(out.slots[0]).toMatchObject({number: 1, name: '6mm flat 3FL', diameterMm: 6, type: 'FLAT', offsetMm: 0});
    expect(out.slots[1]).toMatchObject({number: 2, name: null, diameterMm: null, type: null});
    expect(out.emptySlots).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(describeCamToolUsage('get_tool_table', {})).toBe('Checked tool table');
  });

  test('[R104] parses standard tool types from tool names', () => {
    expect(toolTypeFromName('6mm ball 2FL')).toBe('BALL');
    expect(toolTypeFromName('1/4in end mill')).toBe('FLAT');
    expect(toolTypeFromName('3mm spot drill')).toBe('SPOT_DRILL');
    expect(toolTypeFromName('90deg chamfer 12mm')).toBe('CHAMFER');
    expect(toolTypeFromName('Reference endmill')).toBe('FLAT');
    expect(toolTypeFromName('mystery cutter 201')).toBeUndefined();
  });

  test('[E43] [R105] add_tool proposes the lowest empty slot and rejects used slots, bad names and a full table', () => {
    setTable({1: 'Reference endmill', 2: '3mm drill'});
    const ok = prepareCamWriteTool('add_tool', {name: '6mm ball, 2FL;'});
    expect(ok).toEqual({ok: true, action: {tool: 'add_tool', number: 3, name: '6mm ball  2FL', description: 'Add T3: 6mm ball  2FL'}});
    expect(prepareCamWriteTool('add_tool', {name: 'x', number: 2})).toMatchObject({ok: false, error: expect.stringContaining('already used')});
    expect(prepareCamWriteTool('add_tool', {name: '   '})).toMatchObject({ok: false});
    expect(prepareCamWriteTool('add_tool', {name: 'x', number: 16})).toMatchObject({ok: false});
    expect(prepareCamWriteTool('add_tool', {name: 'a'.repeat(40), number: 5})).toMatchObject({ok: true, action: {name: 'a'.repeat(31)}});

    setTable(Object.fromEntries(Array.from({length: 15}, (_, i) => [i + 1, `T${i + 1} tool`])));
    expect(prepareCamWriteTool('add_tool', {name: 'x'})).toMatchObject({ok: false, error: expect.stringContaining('full')});
  });

  test('[E43] [R105] applying writes $T<n>=<name>,0 only to a still-empty slot and never while a program runs', async () => {
    setTable({});
    const action = {tool: 'add_tool' as const, number: 1, name: '6mm ball 2FL', description: 'Add T1: 6mm ball 2FL'};
    const res = await applyCamWriteAction(action);
    expect(res).toEqual({status: 'applied', number: 1, name: '6mm ball 2FL'});
    expect(sendMock.mock.calls.map(c => c[0])).toEqual(['$TT', '$T1=6mm ball 2FL,0', '$TT']);

    sendMock.mockClear();
    tools[1].name = 'filled meanwhile';
    expect(await applyCamWriteAction(action)).toMatchObject({status: 'error', error: expect.stringContaining('filled meanwhile')});
    expect(sendMock.mock.calls.map(c => c[0])).toEqual(['$TT']);

    sendMock.mockClear();
    setTable({});
    currentState.name = 'Run';
    expect(prepareCamWriteTool('add_tool', {name: 'x'})).toMatchObject({ok: false, error: expect.stringContaining('program runs')});
    expect(await applyCamWriteAction(action)).toMatchObject({status: 'error'});
    expect(sendMock).not.toHaveBeenCalled();
  });

  test('[R104] [R105] [R122] add_tool and update_tool persist structured parameters and get_tool_table reports them', async () => {
    setTable({});
    currentState.name = 'Idle';
    const prop = prepareCamWriteTool('add_tool', {
      name: '12mm woodruff 4mm',
      type: 'WOODRUFF',
      diameterMm: 12,
      fluteLengthMm: 4,
      shankDiameterMm: 6,
      flutes: 6,
    });
    expect(prop.ok).toBe(true);
    if (!prop.ok) return;
    expect(prop.action.description).toContain('WOODRUFF');
    expect(prop.action.params).toMatchObject({type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6, flutes: 6});

    const applied = await applyCamWriteAction(prop.action);
    expect(applied).toEqual({status: 'applied', number: 1, name: '12mm woodruff 4mm'});

    const tableRes = executeCamTool('get_tool_table', {}, makeCtx(roundedModel).ctx);
    const slot1 = (tableRes.data.slots as any[])[0];
    expect(slot1).toMatchObject({
      number: 1, name: '12mm woodruff 4mm', type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 4, shankDiameterMm: 6, flutes: 6,
    });

    // update_tool updates geometry on an existing slot while keeping its Z offset
    tools[1].offset = 4.25;
    sendMock.mockClear();
    const upd = prepareCamWriteTool('update_tool', {number: 1, material: 'Carbide', fluteLengthMm: 3.5});
    expect(upd.ok).toBe(true);
    if (!upd.ok) return;
    const updRes = await applyCamWriteAction(upd.action);
    expect(updRes).toEqual({status: 'applied', number: 1, name: '12mm woodruff 4mm'});
    expect(tools[1]).toMatchObject({offset: 4.25, material: 'Carbide', fluteLengthMm: 3.5, diameterMm: 12});
    // Geometry-only update does not send $T1=
    expect(sendMock.mock.calls.map(c => c[0])).toEqual(['$TT', '$TT']);
    expect(prepareCamWriteTool('update_tool', {number: 2, diameterMm: 6})).toMatchObject({ok: false, error: expect.stringContaining('empty')});
  });

  test('[E214] [E307] [R263] [R287] [R314] list_tool_holders returns the whole editable holder library with flange types, list_fixtures the fixture library; get_tool_table/add_tool/update_tool expose stickoutMm and holderId', async () => {
    setTable({});
    currentState.name = 'Idle';
    await saveToolHolder({
      id: 'custom-tts',
      name: 'TTS 3/8" Weldon',
      style: 'weldon',
      segments: [{heightMm: 25, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'}],
    });
    try {
      const holdersRes = executeCamTool('list_tool_holders', {}, makeCtx(roundedModel).ctx);
      expect(holdersRes.isError).toBeFalsy();
      const holders = holdersRes.data.holders as any[];
      const ids = holders.map(h => h.id);
      expect(ids).toEqual(expect.arrayContaining(['er16', 'er32', 'tg100', 'weldon-3-8', 'chuck-13', 'custom-tts']));
      expect(holders.find(h => h.id == 'er16')).toMatchObject({name: 'ER16', flange: 'CAT40', maxDiameterMm: 63.5});
      expect(holders.every(h => !('predefined' in h))).toBe(true);
      expect(holders.find(h => h.id == 'custom-tts')).toMatchObject({name: 'TTS 3/8" Weldon', maxDiameterMm: 25, totalHeightMm: 25});
      expect(describeCamToolUsage('list_tool_holders', {})).toBe('Checked tool holders');
      // [E307] [R314] the fixture library for set_setup holding.fixture
      const fixturesRes = executeCamTool('list_fixtures', {}, makeCtx(roundedModel).ctx) as any;
      expect(fixturesRes.data.fixtures.map((f: any) => `${f.id}:${f.kind}`)).toEqual(['3-jaw-100mm:chuck', '4-jaw-100mm:chuck', 'kurt-4:vise', 'kurt-6:vise']);
      expect(fixturesRes.data.fixtures.find((f: any) => f.id == 'kurt-4')).toMatchObject({name: 'Kurt 4"', maxOpeningMm: 115, jawWidthMm: 101.6});
      expect(describeCamToolUsage('list_fixtures', {})).toBe('Checked fixtures');

      // add_tool rejects unknown holderId or stickout < fluteLengthMm
      expect(prepareCamWriteTool('add_tool', {name: '6mm flat', holderId: 'no-such-holder'})).toMatchObject({ok: false});
      expect(prepareCamWriteTool('add_tool', {name: '6mm flat', fluteLengthMm: 20, stickoutMm: 15})).toMatchObject({ok: false});

      const addProp = prepareCamWriteTool('add_tool', {
        name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 18, stickoutMm: 24, holderId: 'er16',
      });
      expect(addProp.ok).toBe(true);
      if (!addProp.ok) return;
      await applyCamWriteAction(addProp.action);

      // update_tool updates stickoutMm & holderId and rejects stickout < existing fluteLengthMm
      expect(prepareCamWriteTool('update_tool', {number: 1, stickoutMm: 10})).toMatchObject({ok: false});
      const updProp = prepareCamWriteTool('update_tool', {number: 1, stickoutMm: 28, holderId: 'er16'});
      expect(updProp.ok).toBe(true);
      if (!updProp.ok) return;
      await applyCamWriteAction(updProp.action);

      const tableRes = executeCamTool('get_tool_table', {}, makeCtx(roundedModel).ctx);
      const slot1 = (tableRes.data.slots as any[])[0];
      expect(slot1).toMatchObject({
        number: 1, stickoutMm: 28, holderId: 'er16', holderName: 'ER16', holderMaxDiameterMm: 63.5,
      });
    } finally {
      await deleteToolHolder('custom-tts');
    }
  });
});

describe('CAM plan tools (camTools.ts)', () => {
  test('[E290] [R303] [R107] the agent sees per-setup op numbers of the selected setup; add/move positions stay within the op\'s setup', () => {
    setTable({1: 'Reference endmill', 2: '3mm drill'});
    const {ctx} = makeCtx(roundedModel);
    expect(executeCamTool('set_setup', {name: 'Setup 2', upAxis: '-Z'}, ctx).isError).toBeFalsy();
    expect(executeCamTool('set_plan', {name: 'Two sides', operations: [
      {type: 'face', name: 'Face', setup: 'Setup 1', faceIds: [6], toolNumber: 1},
      {type: 'pocket', name: 'Pocket', setup: 'Setup 1', faceIds: [6], toolNumber: 1},
      {type: 'drill', name: 'Drill', setup: 'Setup 2', toolNumber: 2},
      {type: 'chamfer', name: 'Chamfer', setup: 'Setup 2', edgeIds: [5], toolNumber: 2},
    ]}, ctx).isError).toBeFalsy();
    ctx.activeSetupName = 'Setup 2';
    const plan = executeCamTool('get_plan', {}, ctx).data as any;
    expect(plan.activeSetup).toBe('Setup 2');
    expect(plan.operations.map((o: any) => [o.setup, o.position, o.id])).toEqual([
      ['Setup 1', 1, 1], ['Setup 1', 2, 2], ['Setup 2', 1, 3], ['Setup 2', 2, 4],
    ]);
    expect(buildCamContextSummary(ctx)).toContain('4 operation(s), 2 in the selected setup Setup 2 (op numbers are per setup)');

    const mv = executeCamTool('move_operation', {id: 4, position: 1}, ctx);
    expect(mv.isError).toBeFalsy();
    expect(ctx.plan.operations.map(o => o.name)).toEqual(['Face', 'Pocket', 'Chamfer', 'Drill']);
    expect((mv.data.plan as any).activeSetup).toBe('Setup 2');
    expect(executeCamTool('move_operation', {id: 4, position: 3}, ctx).isError).toBe(true);
    expect(executeCamTool('move_operation', {id: 4, position: 1, setup: 'Setup 1'}, ctx).isError).toBe(true);
    const add = executeCamTool('add_operation', {type: 'drill', name: 'Spot', setup: 'Setup 2', toolNumber: 2, position: 1}, ctx);
    expect(add.isError).toBeFalsy();
    expect(ctx.plan.operations.map(o => o.name)).toEqual(['Face', 'Pocket', 'Spot', 'Chamfer', 'Drill']);

    const decl = (n: string) => CAM_TOOL_DECLARATIONS.find(d => d.name == n)!.description;
    expect(decl('move_operation')).toContain('within its own setup');
    expect(decl('add_operation')).toContain('within its setup');
    expect(decl('get_plan')).toContain('op 2 of the selected setup');
    expect(CAM_SYSTEM_PROMPT).toContain('they mean op 2 of the selected setup');
  });

  test('[E44] [R107] set_plan / add / update / move / remove through executeCamTool commit the plan', () => {
    setTable({1: 'Reference endmill'});
    const {ctx} = makeCtx(roundedModel);

    const set = executeCamTool('set_plan', {
      name: 'Rounded cube',
      operations: [
        {type: 'face', name: 'Facing', faceIds: [6], toolNumber: 1},
        {type: 'fillet', name: 'Fillet R5', faceIds: [3], toolDescription: '6mm ball 2FL'},
      ],
    }, ctx);
    expect(set.isError).toBeFalsy();
    expect(ctx.plan.operations.map(o => o.name)).toEqual(['Facing', 'Fillet R5']);
    expect((set.data.plan as any).toolsRequired.map((t: any) => t.missing)).toEqual([false, true]);

    // invalid: empty slot / unknown face -> error, plan kept
    expect(executeCamTool('set_plan', {operations: [{type: 'face', toolNumber: 9}]}, ctx).isError).toBe(true);
    expect(executeCamTool('add_operation', {type: 'pocket', toolNumber: 1, faceIds: [99]}, ctx).isError).toBe(true);
    expect(ctx.plan.operations).toHaveLength(2);

    const add = executeCamTool('add_operation', {type: 'chamfer', edgeIds: [5], toolDescription: '90deg chamfer 6mm', position: 1}, ctx);
    expect(add.data.operationId).toBe(3);
    expect(ctx.plan.operations.map(o => o.id)).toEqual([3, 1, 2]);
    executeCamTool('move_operation', {id: 3, position: 3}, ctx);
    executeCamTool('update_operation', {id: 3, depthMm: 0.5}, ctx);
    expect(ctx.plan.operations[2]).toMatchObject({id: 3, depthMm: 0.5});
    executeCamTool('remove_operation', {id: 1}, ctx);
    expect(executeCamTool('get_plan', {}, ctx).data.operationCount).toBe(2);
    expect(buildCamContextSummary(ctx)).toContain('Machining plan: "Rounded cube", 2 operation(s)');
    expect(describeCamToolUsage('set_plan', {operations: [{}, {}]})).toBe('Wrote a plan (2 operations)');

    const noModel = makeCtx(undefined).ctx;
    expect(executeCamTool('set_plan', {operations: []}, noModel)).toMatchObject({isError: true});

    // cutDirection "both" allowed on adaptive, rejected on non-adaptive ops
    const adaptiveBoth = executeCamTool('add_operation', {
      type: 'adaptive', name: 'Adaptive mixed', toolNumber: 1, faceIds: [6], cutDirection: 'both',
    }, ctx);
    expect(adaptiveBoth.isError).toBeFalsy();
    expect(ctx.plan.operations.at(-1)?.cutDirection).toBe('both');
    const pocketBoth = executeCamTool('add_operation', {
      type: 'pocket', name: 'Pocket mixed', toolNumber: 1, faceIds: [6], cutDirection: 'both',
    }, ctx);
    expect(pocketBoth.isError).toBe(true);
    expect(String(pocketBoth.data.error)).toContain('adaptive');

    // [R159] restMachining opt-out round-trips through add_operation / update_operation
    const restOff = executeCamTool('add_operation', {
      type: 'pocket', name: 'Full pocket', toolNumber: 1, faceIds: [6], restMachining: false,
    }, ctx);
    expect(restOff.isError).toBeFalsy();
    const added = ctx.plan.operations.find(o => o.name == 'Full pocket');
    expect(added?.restMachining).toBe(false);
    const restOn = executeCamTool('update_operation', {id: added!.id, restMachining: true}, ctx);
    expect(restOn.isError).toBeFalsy();
    expect(ctx.plan.operations.find(o => o.id == added!.id)?.restMachining).toBe(true);

    // [R172] the agent can turn load-based feed optimization on with a watt target
    const fo = executeCamTool('update_operation', {id: added!.id, feedOptimize: true, feedOptTargetW: 120}, ctx);
    expect(fo.isError).toBeFalsy();
    expect(ctx.plan.operations.find(o => o.id == added!.id)).toMatchObject({feedOptimize: true, feedOptTargetW: 120});
  });

  test('[E50] [R112] get_setups, set_setup, set_origin and remove_setup edit setups and update the context summary', () => {
    setTable({1: 'Reference endmill'});
    const {ctx} = makeCtx(roundedModel);

    // Context summary names Setup 1 and its origin
    expect(buildCamContextSummary(ctx)).toContain('Setup 1 [active] (up +Z, zero at centre, stock top)');

    const initial = executeCamTool('get_setups', {}, ctx);
    expect(initial.isError).toBeFalsy();
    expect((initial.data.setups as any)).toHaveLength(1);
    expect((initial.data.setups as any)[0].placedStock.sizeMm).toEqual([10, 10, 10]);
    expect((initial.data.stock as any).computedMm).toEqual({lengthMm: 10, widthMm: 10, heightMm: 10});

    // Add Setup 2 with planar face #4 up (bottom face -> -Z up, Z0 on face #4)
    const s2 = executeCamTool('set_setup', {name: 'Setup 2', upFaceId: 4}, ctx);
    expect(s2.isError).toBeFalsy();
    expect((s2.data.setup as any).zeroAt).toBe('centre, Face #4');

    // Move Setup 1 origin to front-left corner
    const orig = executeCamTool('set_origin', {setup: 'Setup 1', xy: 'front-left'}, ctx);
    expect(orig.isError).toBeFalsy();
    expect((orig.data.setup as any).zeroAt).toBe('front-left corner, stock top');
    expect(buildCamContextSummary(ctx)).toContain('zero at front-left corner, stock top');

    // Cylinder and tube stock reject corner origins; tube reports outer/inner diameters
    expect(executeCamTool('set_stock', {shape: 'cylinder'}, ctx).isError).toBeFalsy();
    expect(ctx.plan.setups[0].originXY).toBe('centre');  // round stock: every setup's XY origin is centre
    expect(executeCamTool('set_origin', {setup: 'Setup 2', xy: 'front-right'}, ctx).isError).toBe(true);
    const tube = executeCamTool('set_stock', {shape: 'tube', diameterMm: 50, innerDiameterMm: 30, heightMm: 15}, ctx);
    expect(tube.isError).toBeFalsy();
    expect((tube.data.stock as any).computedMm).toEqual({outerDiameterMm: 50, innerDiameterMm: 30, heightMm: 15});
    expect(executeCamTool('set_origin', {setup: 'Setup 2', xy: 'front-left'}, ctx).isError).toBe(true);
    expect(executeCamTool('set_stock', {shape: 'tube', diameterMm: 50, innerDiameterMm: 55}, ctx).isError).toBe(true);

    // Non-planar face rejected
    expect(executeCamTool('set_setup', {name: 'Setup 2', upFaceId: 3}, ctx).isError).toBe(true);

    // Remove Setup 1 refused when an operation uses it
    executeCamTool('add_operation', {type: 'face', setup: 'Setup 1', toolNumber: 1, faceIds: [6]}, ctx);
    expect(executeCamTool('remove_setup', {name: 'Setup 1'}, ctx).isError).toBe(true);

    // Remove unused Setup 2 succeeds
    expect(executeCamTool('remove_setup', {name: 'Setup 2'}, ctx).isError).toBeFalsy();
    expect(ctx.plan.setups).toHaveLength(1);
    expect(describeCamToolUsage('set_origin', {xy: 'centre'})).toBe('Set origin (centre)');
  });

  test('[E127] [R184] set_origin refs through the agent tools: validated, described with probing steps, cleared', () => {
    const {ctx} = makeCtx(roundedModel);
    const decl = CAM_TOOL_DECLARATIONS.find(d => d.name == 'set_origin') as any;
    expect(Object.keys(decl.parameters.properties)).toEqual(expect.arrayContaining(['refs', 'offsetMm', 'reason', 'clearRefs']));
    expect(decl.description).toMatch(/second and later setups/);
    expect(decl.description).toMatch(/avoid sharp edges/);

    const res = executeCamTool('set_origin', {setup: 'Setup 1', refs: [{axes: 'XZ', faceId: 3}, {axes: 'Y', faceId: 2}], reason: 'arc and front face'}, ctx);
    expect(res.isError).toBeFalsy();
    const setup = res.data.setup as any;
    expect(setup.zeroAt).toBe('X0 Z0: \u00d810.00 arc (face #3) \u00b7 Y0: face #2');
    expect(setup.originRefs).toMatchObject({reason: 'arc and front face', error: null,
      probing: ['1. \u00d810.00 arc (face #3): 4 touches (OD)', '2. Face #2: 1 touch']});
    expect(buildCamContextSummary(ctx)).toContain('zero at X0 Z0: \u00d810.00 arc (face #3) \u00b7 Y0: face #2');
    expect(describeCamToolUsage('set_origin', {refs: []})).toBe('Set origin references');

    const bad = executeCamTool('set_origin', {setup: 'Setup 1', refs: [{axes: 'Y', faceId: 1}]}, ctx);
    expect(bad.isError).toBe(true);
    expect(bad.data.error).toBe('Y0 is not fixed: face #1 is within 20\u00b0 of parallel to the Y axis.');
    expect(ctx.plan.setups[0].originRefs?.refs).toHaveLength(2);

    expect(executeCamTool('set_origin', {setup: 'Setup 1', clearRefs: true}, ctx).isError).toBeFalsy();
    expect(ctx.plan.setups[0].originRefs).toBeUndefined();
  });

  test('[E123] [R112] [R180] set_setup tiltAxis/tiltDeg round-trip through the agent tools and context summary', () => {
    const {ctx} = makeCtx(roundedModel);
    const decl = CAM_TOOL_DECLARATIONS.find(d => d.name == 'set_setup') as any;
    expect(decl.parameters.properties.tiltAxis.enum).toEqual(['X', 'Y']);
    expect(decl.parameters.properties.tiltDeg.description).toContain('no G68');

    const res = executeCamTool('set_setup', {name: 'Setup 2', tiltAxis: 'Y', tiltDeg: 10}, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.data.setup).toMatchObject({tiltAxis: 'Y', tiltDeg: 10, orientation: '+Z \u00b7 tilt Y 10\u00b0'});
    const got = executeCamTool('get_setups', {}, ctx).data.setups as any[];
    expect(got[1]).toMatchObject({name: 'Setup 2', tiltAxis: 'Y', tiltDeg: 10});
    expect(buildCamContextSummary(ctx)).toContain('Setup 2 (up +Z \u00b7 tilt Y 10\u00b0, zero at');

    const bad = executeCamTool('set_setup', {name: 'Setup 2', tiltDeg: 50}, ctx);
    expect(bad.isError).toBe(true);
    expect(ctx.plan.setups[1].tilt).toEqual({axis: 'Y', deg: 10});
  });

  test('[E134] [R196] [R199] [R188] set_stock sets the shared stock; set_setup refuses stock; add_operation needs a setup when there are several', () => {
    setTable({1: 'Reference endmill'});
    const {ctx} = makeCtx(roundedModel);
    const decl = CAM_TOOL_DECLARATIONS.find(d => d.name == 'set_stock') as any;
    expect(Object.keys(decl.parameters.properties)).toEqual(expect.arrayContaining(['shape', 'mode', 'axis', 'marginTopMm', 'lengthMm', 'innerDiameterMm']));
    const setupDecl = CAM_TOOL_DECLARATIONS.find(d => d.name == 'set_setup') as any;
    expect(Object.keys(setupDecl.parameters.properties)).not.toContain('stockShape');

    const res = executeCamTool('set_stock', {shape: 'box', marginTopMm: 1}, ctx);
    expect(res.isError).toBeFalsy();
    expect(describeCamToolUsage('set_stock', {})).toBe('Updated stock');
    const plan = executeCamTool('get_plan', {}, ctx).data as any;
    expect(plan.stock).toMatchObject({shape: 'box', mode: 'auto', axis: '+Z', marginTopMm: 1, computedMm: {lengthMm: 10, widthMm: 10, heightMm: 11}});
    expect(buildCamContextSummary(ctx)).toContain('Stock (shared by all setups): box along +Z, auto (margins side 0, top 1, bottom 0 mm), 10 \u00d7 10 \u00d7 11 mm');

    // a size implies fixed; bad values change nothing
    expect(executeCamTool('set_stock', {lengthMm: 30}, ctx).isError).toBeFalsy();
    expect(ctx.plan.stock).toMatchObject({mode: 'fixed', lengthMm: 30});
    const before = ctx.plan.stock;
    for (const args of [{shape: 'cone'}, {axis: 'W'}, {marginTopMm: -1}, {shape: 'tube', diameterMm: 20, innerDiameterMm: 20}]) {
      expect(executeCamTool('set_stock', args, ctx).isError).toBe(true);
    }
    expect(ctx.plan.stock).toBe(before);
    expect(executeCamTool('set_stock', {axis: 'y'}, ctx).isError).toBeFalsy();
    expect(ctx.plan.stock.axis).toBe('+Y');

    // set_setup takes no stock parameters
    const stockOnSetup = executeCamTool('set_setup', {name: 'Setup 2', stockShape: 'box', marginTopMm: 2}, ctx);
    expect(stockOnSetup.isError).toBe(true);
    expect(String(stockOnSetup.data.error)).toContain('set_stock');
    expect(ctx.plan.setups).toHaveLength(1);

    // one setup: add_operation defaults to it; two setups: setup is required
    expect(executeCamTool('add_operation', {type: 'face', toolNumber: 1, faceIds: [6]}, ctx).isError).toBeFalsy();
    expect(ctx.plan.operations[0].setup).toBe('Setup 1');
    executeCamTool('set_setup', {name: 'Setup 2', upAxis: '-Z'}, ctx);
    const noSetup = executeCamTool('add_operation', {type: 'face', toolNumber: 1, faceIds: [4]}, ctx);
    expect(noSetup.isError).toBe(true);
    expect(String(noSetup.data.error)).toContain('setup is required');
    expect(executeCamTool('add_operation', {type: 'face', setup: 'Setup 2', toolNumber: 1, faceIds: [4]}, ctx).isError).toBeFalsy();
    // get_setups reports the shared stock and each setup's placed stock
    const setups = executeCamTool('get_setups', {}, ctx).data as any;
    expect(setups.stock.axis).toBe('+Y');
    expect(setups.setups[1].placedStock.shapeInSetup).toBe('box');
  });
});

describe('offline tool table ([R223])', () => {
  const {ConnectionStatus, setConnectionStatus} = require('../http/connection') as typeof import('../http/connection');
  afterEach(() => setConnectionStatus(ConnectionStatus.CONNECTED));

  test('[R223] while FluidNC is offline the CAM Assistant cannot write the tool table and nothing is sent', async () => {
    currentState.name = 'Idle';
    setConnectionStatus(ConnectionStatus.DISCONNECTED);
    sendMock.mockClear();
    const action = {tool: 'add_tool' as const, number: 1, name: '6mm ball 2FL', description: 'Add T1: 6mm ball 2FL'};
    expect(await applyCamWriteAction(action)).toEqual({status: 'error', error: 'FluidNC is offline: the tool table is read-only.'});
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe('CAM agent model edit tools (camTools.ts)', () => {
  /** A context whose edits go through the real validation, like the CAM tab ([R256]). */
  function editCtx(model = plateModel) {
    const {ctx} = makeCtx(model);
    let edits: ModelEdit[] = [];
    ctx.modelEdits = {edits, failed: []};
    ctx.setModelEdit = jest.fn(async req => {
      const next = 'clear' in req ? {edits: withoutEdit(model, edits, req.faceId)} : withEdit(model, edits, req);
      if ('error' in next) return {error: `Cannot edit face #${req.faceId}: ${next.error}`};
      edits = next.edits;
      ctx.modelEdits = {edits, failed: []};
      return {edits};
    });
    return ctx;
  }

  test('[E208] [R256] edit_model applies, get_model_edits lists, clear removes; invalid calls change nothing', async () => {
    const ctx = editCtx();
    expect(CAM_TOOL_DECLARATIONS.map(d => d.name)).toEqual(expect.arrayContaining(['get_model_edits', 'edit_model']));
    expect(CAM_TOOL_DECLARATIONS.find(d => d.name == 'edit_model')!.description).toContain('STEP file');
    const applied = await executeEditModel({faceId: 8, diameterMm: 6.6}, ctx);
    expect(applied.isError).toBeUndefined();
    expect(applied.data).toMatchObject({status: 'applied', edits: [{faceId: 8, kind: 'diameter', diameterMm: 6.6, originalDiameterMm: 6, applied: true}]});
    expect(executeCamTool('get_model_edits', {}, ctx).data).toMatchObject({edits: [{faceId: 8, diameterMm: 6.6, applied: true}]});
    expect(buildCamContextSummary(ctx)).toContain('Model edits: Face #8 \u00d86.6 mm (was \u00d86)');

    const wrongKind = await executeEditModel({faceId: 8, offsetMm: 1}, ctx);
    expect(wrongKind.isError).toBe(true);
    expect(String(wrongKind.data.error)).toContain('Cannot edit face #8: Face #8 is cylindrical');
    const unknown = await executeEditModel({faceId: 99, diameterMm: 5}, ctx);
    expect(String(unknown.data.error)).toContain('Face #99 does not exist');
    expect((await executeEditModel({faceId: 3}, ctx)).data.error).toBe('Give exactly one of offsetMm, diameterMm or clear: true.');
    expect((await executeEditModel({faceId: 3, offsetMm: 1, diameterMm: 2}, ctx)).isError).toBe(true);
    expect((await executeEditModel({faceId: 0, offsetMm: 1}, ctx)).isError).toBe(true);
    expect((await executeEditModel({faceId: 3, offsetMm: 'a'}, ctx)).isError).toBe(true);
    expect(ctx.modelEdits!.edits).toHaveLength(1);

    const cleared = await executeEditModel({faceId: 8, clear: true}, ctx);
    expect(cleared.data).toMatchObject({status: 'removed', edits: []});
    expect(describeCamToolUsage('edit_model', {faceId: 8, diameterMm: 6.6})).toBe('Set face #8 to \u00d86.6 mm');
    expect(executeCamTool('edit_model', {faceId: 8, diameterMm: 6.6}, ctx).isError).toBe(true);  // async only
    // without a model
    expect((await executeEditModel({faceId: 8, diameterMm: 6.6}, makeCtx().ctx)).data.error).toBe('No STEP model is loaded.');
  });

  test('[E209] [R256] edit_model on either half of a split cylinder canonicalizes, reports faceIds, and clears via either half', async () => {
    const ctx = editCtx(splitModel);
    expect(CAM_TOOL_DECLARATIONS.find(d => d.name == 'edit_model')!.description).toContain('Split full cylinders');
    const applied = await executeEditModel({faceId: 10, diameterMm: 7}, ctx);
    expect(applied.isError).toBeUndefined();
    expect(applied.data).toMatchObject({
      status: 'applied',
      edits: [{faceId: 9, faceIds: [9, 10], kind: 'diameter', diameterMm: 7, originalDiameterMm: 6, applied: true}],
    });
    expect(buildCamContextSummary(ctx)).toContain('Model edits: Faces #9, #10 \u00d87 mm (was \u00d86)');

    // Updating via canonical half #9 replaces without duplicating
    const updated = await executeEditModel({faceId: 9, diameterMm: 5.5}, ctx);
    expect(updated.data).toMatchObject({status: 'applied', edits: [{faceId: 9, faceIds: [9, 10], diameterMm: 5.5}]});
    expect(ctx.modelEdits!.edits).toHaveLength(1);

    // Clearing via sibling half #10 removes canonical #9
    const cleared = await executeEditModel({faceId: 10, clear: true}, ctx);
    expect(cleared.data).toMatchObject({status: 'removed', edits: []});

    // Edge cases: missing setModelEdit, non-boolean clear, and planar move offsetMm
    const {ctx: noEditCtx} = makeCtx(plateModel);
    expect((await executeEditModel({faceId: 1, offsetMm: 0.5}, noEditCtx)).data.error).toMatch(/not available/i);
    expect((await executeEditModel({faceId: 1, clear: 'yes'}, ctx)).data.error).toBe('clear must be true.');

    const plateCtx = editCtx(plateModel);
    const topFace = plateModel.faces.find(f => f.surfaceType == 'planar' && f.normal && f.normal[2] > 0.9 && f.area > 500)!;
    const moved = await executeEditModel({faceId: topFace.id, offsetMm: 0.5}, plateCtx);
    expect(moved.isError).toBeUndefined();
    expect(moved.data).toMatchObject({status: 'applied', edits: [{faceId: topFace.id, kind: 'move', offsetMm: 0.5, applied: true}]});
  });
});

describe('CAM tool filters, context summary, usage labels, and edge cases (camTools.ts)', () => {
  beforeEach(() => {
    sendMock.mockClear();
    currentState.name = 'Idle';
    currentModal.units = 'G21';
    currentModal.tool = 1;
    localStorage.clear();
  });

  afterEach(() => {
    currentModal.units = 'G21';
    currentState.name = 'Idle';
  });

  test('[R101] [R102] list_faces, get_face_details, list_edges, get_edge_details, measure_distance filters and validation', () => {
    const {ctx} = makeCtx(roundedModel);

    // list_faces with all filters + truncation
    const filteredFaces = executeCamTool('list_faces', {
      partIndex: 0, minZ: -1, maxZ: 11, minArea: 1, maxArea: 1000, limit: 2,
    }, ctx);
    expect(filteredFaces.isError).toBeFalsy();
    expect(filteredFaces.data.truncated).toBe(true);
    expect(filteredFaces.data.faces as any[]).toHaveLength(2);

    // get_face_details errors
    expect(executeCamTool('get_face_details', {faceIds: [1]}, makeCtx(undefined).ctx).isError).toBe(true);
    expect(executeCamTool('get_face_details', {faceIds: []}, ctx).isError).toBe(true);
    expect(executeCamTool('get_face_details', {faceIds: ['not-int']}, ctx).isError).toBe(true);
    expect(executeCamTool('get_face_details', {faceIds: [999]}, ctx).isError).toBe(true);

    // list_edges with all filters + truncation
    expect(executeCamTool('list_edges', {}, makeCtx(undefined).ctx).isError).toBe(true);
    const filteredEdges = executeCamTool('list_edges', {
      partIndex: 0, kind: 'circular', closed: false, faceId: 3,
      minLength: 1, maxLength: 100, minRadius: 1, maxRadius: 20, limit: 1,
    }, ctx);
    expect(filteredEdges.isError).toBeFalsy();
    expect(filteredEdges.data.totalMatching).toBe(2);
    expect(filteredEdges.data.truncated).toBe(true);

    const zEdges = executeCamTool('list_edges', {zLevel: 10}, ctx);
    expect(zEdges.isError).toBeFalsy();
    expect(zEdges.data.totalMatching).toBeGreaterThan(0);

    // get_edge_details straight edge (direction + bounds) and errors
    const straightEdge = roundedModel.edges.find(e => e.kind == 'straight')!;
    const straightDetail = executeCamTool('get_edge_details', {edgeIds: [straightEdge.id]}, ctx);
    expect((straightDetail.data.edges as any[])[0]).toMatchObject({kind: 'straight', directionAxis: expect.any(String), bounds: expect.any(Object)});
    expect(executeCamTool('get_edge_details', {edgeIds: [1]}, makeCtx(undefined).ctx).isError).toBe(true);
    expect(executeCamTool('get_edge_details', {edgeIds: []}, ctx).isError).toBe(true);
    expect(executeCamTool('get_edge_details', {edgeIds: [999]}, ctx).isError).toBe(true);

    // measure_distance: point-to-point, edge-to-point, and all validation errors
    const ptDist = executeCamTool('measure_distance', {
      fromKind: 'point', fromPoint: [0, 0, 0], toKind: 'point', toPoint: [3, 4, 0],
    }, ctx);
    expect(ptDist.isError).toBeFalsy();
    expect(ptDist.data.minDistanceMm).toBeCloseTo(5, 3);
    expect(ptDist.data.angleDeg).toBeUndefined();

    const edgePt = executeCamTool('measure_distance', {
      fromKind: 'edge', fromId: straightEdge.id, toKind: 'point', toPoint: [0, 0, 0],
    }, ctx);
    expect(edgePt.isError).toBeFalsy();

    expect(executeCamTool('measure_distance', {fromKind: 'point', fromPoint: [0, 0, 0], toKind: 'point', toPoint: [1, 0, 0]}, makeCtx(undefined).ctx).isError).toBe(true);
    expect(executeCamTool('measure_distance', {fromKind: 'bogus', toKind: 'point', toPoint: [0, 0, 0]}, ctx).isError).toBe(true);
    expect(executeCamTool('measure_distance', {fromKind: 'face', fromId: 0, toKind: 'point', toPoint: [0, 0, 0]}, ctx).isError).toBe(true);
    expect(executeCamTool('measure_distance', {fromKind: 'point', fromPoint: [1, 2], toKind: 'point', toPoint: [0, 0, 0]}, ctx).isError).toBe(true);
    expect(executeCamTool('measure_distance', {fromKind: 'point', fromPoint: [0, 0, 0], toKind: 'face', toId: 999}, ctx).isError).toBe(true);
  });

  test('[R101] [R102] select_faces, select_edges, set_view, capture_viewport, update_plan_info, and misc tool branches', () => {
    const {ctx, viewCalls} = makeCtx(roundedModel);
    const selectSetup = jest.fn();
    ctx.selectSetup = selectSetup;

    // select_faces add/remove/invalid
    expect(executeCamTool('select_faces', {faceIds: [1, 2], mode: 'replace'}, ctx).data.selectedFaceIds).toEqual([1, 2]);
    expect(executeCamTool('select_faces', {faceIds: [3], mode: 'add'}, ctx).data.selectedFaceIds).toEqual([1, 2, 3]);
    expect(executeCamTool('select_faces', {faceIds: [2], mode: 'remove'}, ctx).data.selectedFaceIds).toEqual([1, 3]);
    expect(executeCamTool('select_faces', {faceIds: 'bad'}, ctx).isError).toBe(true);
    expect(executeCamTool('select_faces', {faceIds: [999]}, ctx).isError).toBe(true);

    // select_edges add/remove/invalid
    expect(executeCamTool('select_edges', {edgeIds: [1, 2], mode: 'replace'}, ctx).data.selectedEdgeIds).toEqual([1, 2]);
    expect(executeCamTool('select_edges', {edgeIds: [3], mode: 'add'}, ctx).data.selectedEdgeIds).toEqual([1, 2, 3]);
    expect(executeCamTool('select_edges', {edgeIds: [1], mode: 'remove'}, ctx).data.selectedEdgeIds).toEqual([2, 3]);
    expect(executeCamTool('select_edges', {edgeIds: 'bad'}, ctx).isError).toBe(true);

    // set_view valid + invalid
    const viewOk = executeCamTool('set_view', {
      view: 'top', showEdges: false, showAxes: false, partVisibility: [{partIndex: 0, visible: false}],
    }, ctx);
    expect(viewOk.isError).toBeFalsy();
    expect(viewOk.data).toMatchObject({ok: true, view: 'top', showEdges: false, showAxes: false});
    expect(viewCalls).toHaveLength(1);
    expect(executeCamTool('set_view', {view: 'backside'}, ctx).isError).toBe(true);
    expect(executeCamTool('set_view', {partVisibility: [{partIndex: 0, visible: true}]}, makeCtx(undefined).ctx).isError).toBe(true);
    expect(executeCamTool('set_view', {partVisibility: [null]}, ctx).isError).toBe(true);
    expect(executeCamTool('set_view', {partVisibility: [{partIndex: 5, visible: true}]}, ctx).isError).toBe(true);

    // capture_viewport invalid view, default current view, and unavailable snapshot
    expect(executeCamTool('capture_viewport', {view: 'invalid'}, ctx).isError).toBe(true);
    expect(executeCamTool('capture_viewport', {}, ctx).data.view).toBe('current');
    ctx.captureViewport = () => undefined;
    expect(executeCamTool('capture_viewport', {}, ctx).isError).toBe(true);

    // update_plan_info, selectSetup callback on set_setup/set_origin, sync-only errors, unknown tool
    expect(executeCamTool('update_plan_info', {name: 'Updated', material: 'Aluminum (6061)'}, ctx).isError).toBeFalsy();
    expect(ctx.plan.name).toBe('Updated');
    expect(executeCamTool('set_setup', {name: 'Setup 2', upAxis: '-Z'}, ctx).isError).toBeFalsy();
    expect(selectSetup).toHaveBeenCalledWith('Setup 2');
    expect(executeCamTool('set_origin', {setup: 'Setup 2', xy: 'front-left'}, ctx).isError).toBeFalsy();
    expect(selectSetup).toHaveBeenLastCalledWith('Setup 2');
    expect(executeCamTool('simulate_operations', {}, ctx).isError).toBe(true);
    expect(executeCamTool('get_model_edits', {}, makeCtx(undefined).ctx).isError).toBe(true);
    expect(executeCamTool('not_a_real_tool', {}, ctx).isError).toBe(true);

    // suggest_feeds_speeds reading from configured tool slot and plan material
    setTable({1: '6mm flat 3FL'});
    tools[1].type = 'FLAT';
    tools[1].diameterMm = 6;
    tools[1].flutes = 3;
    tools[1].fluteLengthMm = 18;
    tools[1].shankDiameterMm = 6;
    tools[1].cornerRadiusMm = 0.2;
    tools[1].tipAngleDeg = 90;
    tools[1].taperAngleDeg = 2;
    tools[1].material = 'Carbide';
    tools[1].stickoutMm = 25;
    tools[1].holderId = 'er16';
    const sug = executeCamTool('suggest_feeds_speeds', {toolNumber: 1, opType: 'pocket'}, ctx);
    expect(sug.isError).toBeFalsy();
    expect(sug.data.spindleRpm).toBeGreaterThan(0);

    // get_machine_context & get_tool_table expose every structured tool param and inch mode
    currentModal.units = 'G20';
    currentState.wpos = [1.2345, 2.5, -3];
    currentState.mpos = [10, 20, -5];
    const mc = executeCamTool('get_machine_context', {}, ctx).data as any;
    expect(mc.units).toBe('in (G20)');
    expect(mc.wposMm).toEqual([1.235, 2.5, -3]);
    expect(mc.configuredTools[0]).toMatchObject({
      fluteLengthMm: 18, shankDiameterMm: 6, cornerRadiusMm: 0.2, flutes: 3,
      tipAngleDeg: 90, taperAngleDeg: 2, material: 'Carbide', stickoutMm: 25,
      holderId: 'er16', holderName: 'ER16',
    });
    const tt = executeCamTool('get_tool_table', {}, ctx).data as any;
    expect(tt.displayUnits).toBe('in');
    expect(tt.slots[0]).toMatchObject({
      cornerRadiusMm: 0.2, tipAngleDeg: 90, taperAngleDeg: 2, material: 'Carbide', active: true,
    });
  });

  test('[R101] buildCamContextSummary covers inch mode, SD/Dropbox sources, overflow selections, holding, failed edits, and review items', () => {
    currentModal.units = 'G20';
    const sdModel: StepModel = {...roundedModel, source: 'sd', sourcePath: '/sd/part.step'};
    const {ctx} = makeCtx(sdModel);
    ctx.plan = {
      ...ctx.plan,
      setups: [{
        ...ctx.plan.setups[0],
        holding: {kind: 'other', note: 'soft jaws'},
        unresolvedRefs: ['origin face #99'],
      }],
    };
    // Select >8 faces (including a missing ID) and >10 edges
    ctx.selectFaces([1, 2, 3, 4, 5, 6, 7, 99, 100], 'replace', false);
    ctx.selectEdges([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 'replace', false);
    ctx.modelEdits = {
      edits: [{kind: 'move', faceId: 1, offsetMm: 1, face: {type: 'planar', areaMm2: 100}}],
      failed: [{faceId: 1, reason: 'non-perpendicular'}],
    };

    const summary = buildCamContextSummary(ctx);
    expect(summary).toContain('inches (G20)');
    expect(summary).toContain('SD: /sd/part.step');
    expect(summary).toContain('(+1 more)');
    expect(summary).toContain('soft jaws');
    expect(summary).toContain('(not applied)');
    expect(summary).toContain('References to review');
    expect(summary).toContain('#10 (+1 more)');

    const dbxModel: StepModel = {...roundedModel, source: 'dropbox', sourcePath: undefined};
    expect(buildCamContextSummary(makeCtx(dbxModel).ctx)).toContain('Dropbox: rounded-cube.step');
  });

  test('[R100] [R101] describeCamToolUsage and describeCamToolActivity format all 32 tools and variants', () => {
    expect(describeCamToolUsage('get_model_summary', {})).toBe('Inspected model summary');
    expect(describeCamToolUsage('list_faces', {})).toBe('Listed faces');
    expect(describeCamToolUsage('list_faces', {surfaceType: 'planar', normalAxis: '+Z'})).toBe('Listed planar +Z faces');
    expect(describeCamToolUsage('get_face_details', {faceIds: [4]})).toBe('Inspected Face #4');
    expect(describeCamToolUsage('get_face_details', {faceIds: [1, 2]})).toBe('Inspected 2 faces');
    expect(describeCamToolUsage('list_edges', {})).toBe('Listed edges');
    expect(describeCamToolUsage('list_edges', {kind: 'circular', faceId: 3})).toBe('Listed circular on Face #3 edges');
    expect(describeCamToolUsage('get_edge_details', {edgeIds: [5]})).toBe('Inspected Edge #5');
    expect(describeCamToolUsage('get_edge_details', {edgeIds: [5, 6]})).toBe('Inspected 2 edges');
    expect(describeCamToolUsage('measure_distance', {})).toBe('Measured distance');
    expect(describeCamToolUsage('get_machine_context', {})).toBe('Checked machine & tools');
    expect(describeCamToolUsage('suggest_feeds_speeds', {})).toBe('Calculated feeds & speeds');
    expect(describeCamToolUsage('get_plan', {})).toBe('Read the plan');
    expect(describeCamToolUsage('set_plan', {operations: [{}]})).toBe('Wrote a plan (1 operation)');
    expect(describeCamToolUsage('update_plan_info', {})).toBe('Updated plan info');
    expect(describeCamToolUsage('add_operation', {name: 'Face top'})).toBe('Added operation "Face top"');
    expect(describeCamToolUsage('add_operation', {})).toBe('Added an operation');
    expect(describeCamToolUsage('update_operation', {id: 3})).toBe('Updated operation 3');
    expect(describeCamToolUsage('remove_operation', {id: 3})).toBe('Removed operation 3');
    expect(describeCamToolUsage('move_operation', {id: 3})).toBe('Moved operation 3');
    expect(describeCamToolUsage('get_setups', {})).toBe('Checked setups');
    expect(describeCamToolUsage('set_setup', {name: 'Setup 2'})).toBe('Updated setup "Setup 2"');
    expect(describeCamToolUsage('set_setup', {})).toBe('Updated setup');
    expect(describeCamToolUsage('set_origin', {clearRefs: true})).toBe('Cleared origin references');
    expect(describeCamToolUsage('set_origin', {})).toBe('Updated work origin');
    expect(describeCamToolUsage('remove_setup', {name: 'Setup 2'})).toBe('Removed setup "Setup 2"');
    expect(describeCamToolUsage('remove_setup', {})).toBe('Removed setup');
    expect(describeCamToolUsage('add_tool', {number: 3})).toBe('Proposed adding T3');
    expect(describeCamToolUsage('add_tool', {})).toBe('Proposed adding a tool');
    expect(describeCamToolUsage('update_tool', {number: 2})).toBe('Proposed updating T2');
    expect(describeCamToolUsage('update_tool', {})).toBe('Proposed updating a tool');
    expect(describeCamToolUsage('select_faces', {faceIds: []})).toBe('Cleared face selection');
    expect(describeCamToolUsage('select_faces', {faceIds: [7]})).toBe('Selected Face #7');
    expect(describeCamToolUsage('select_faces', {faceIds: [1, 2]})).toBe('Selected 2 faces');
    expect(describeCamToolUsage('select_edges', {edgeIds: []})).toBe('Cleared edge selection');
    expect(describeCamToolUsage('select_edges', {edgeIds: [2]})).toBe('Selected Edge #2');
    expect(describeCamToolUsage('clear_selection', {})).toBe('Cleared selection');
    expect(describeCamToolUsage('set_view', {view: 'iso'})).toBe('Set view (iso)');
    expect(describeCamToolUsage('set_view', {})).toBe('Updated viewport');
    expect(describeCamToolUsage('capture_viewport', {})).toBe('Captured 3D viewport');
    expect(describeCamToolUsage('simulate_operations', {})).toBe('Simulated operations');
    expect(describeCamToolUsage('simulate_operations', {operationIds: [1]})).toBe('Simulated 1 operation');
    expect(describeCamToolUsage('simulate_operations', {operationIds: [1, 2]})).toBe('Simulated 2 operations');
    expect(describeCamToolUsage('get_model_edits', {})).toBe('Read model edits');
    expect(describeCamToolUsage('edit_model', {faceId: 4, clear: true})).toBe('Removed the edit of face #4');
    expect(describeCamToolUsage('edit_model', {faceId: 4, offsetMm: -0.5})).toBe('Moved face #4 -0.5 mm');
    expect(describeCamToolUsage('custom_tool', {})).toBe('Called custom_tool');

    expect(describeCamToolActivity('simulate_operations', {})).toBe('Simulating operations');
    expect(describeCamToolActivity('simulate_operations', {operationIds: [1]})).toBe('Simulating 1 operation');
    expect(describeCamToolActivity('simulate_operations', {operationIds: [1, 2]})).toBe('Simulating 2 operations');
    expect(describeCamToolActivity('edit_model', {faceId: 8})).toBe('Editing face #8');
    expect(describeCamToolActivity('get_plan', {})).toBeUndefined();
  });

  test('[R105] prepareCamWriteTool and applyCamWriteAction edge cases and error handling', async () => {
    setTable({1: '6mm flat 2FL'});

    expect(prepareCamWriteTool('delete_tool', {})).toMatchObject({ok: false, error: expect.stringContaining('Unknown write tool')});
    expect(prepareCamWriteTool('add_tool', {name: 'x', stickoutMm: -5})).toMatchObject({ok: false, error: expect.stringContaining('stickoutMm')});
    expect(prepareCamWriteTool('update_tool', {number: 0, name: 'x'})).toMatchObject({ok: false});
    expect(prepareCamWriteTool('update_tool', {number: 1, name: '   '})).toMatchObject({ok: false});
    expect(prepareCamWriteTool('update_tool', {number: 1})).toMatchObject({ok: false, error: expect.stringContaining('at least one parameter')});

    // Full param summary formatting
    const fullProp = prepareCamWriteTool('add_tool', {
      name: '6mm bull tapered',
      type: 'BULL',
      diameterMm: 6,
      fluteLengthMm: 16,
      shankDiameterMm: 6,
      cornerRadiusMm: 0.5,
      flutes: 4,
      tipAngleDeg: 118,
      taperAngleDeg: 3,
      material: 'Carbide',
      stickoutMm: 22,
      holderId: 'er16',
    });
    expect(fullProp.ok).toBe(true);
    if (fullProp.ok) {
      expect(fullProp.action.description).toContain('CR0.5');
      expect(fullProp.action.description).toContain('118\u00b0');
      expect(fullProp.action.description).toContain('taper 3\u00b0');
      expect(fullProp.action.description).toContain('SO22mm');
      expect(fullProp.action.description).toContain('ER16');
    }

    // applyCamWriteAction: refreshTools failure
    sendMock.mockRejectedValueOnce(new Error('timeout'));
    expect(await applyCamWriteAction({tool: 'add_tool', number: 2, name: '3mm drill', description: 'Add T2'}))
        .toMatchObject({status: 'error', error: expect.stringContaining('Could not read the tool table')});

    // applyCamWriteAction: update_tool when slot was cleared meanwhile
    expect(await applyCamWriteAction({tool: 'update_tool', number: 2, name: '3mm drill', description: 'Update T2'}))
        .toMatchObject({status: 'error', error: expect.stringContaining('cleared meanwhile')});

    // applyCamWriteAction: controller write throws
    sendMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('write denied'));
    expect(await applyCamWriteAction({tool: 'add_tool', number: 2, name: '3mm drill', description: 'Add T2'}))
        .toEqual({status: 'error', error: 'write denied'});
  });

  test('[E250] [R104] [R105] [R107] [R283] PROBE slots are excluded from CAM get_tool_table, get_machine_context, suggest_feeds_speeds, writes, and operations', () => {
    setTable({1: '6mm flat 3FL', 15: '2mm probe'});
    tools[1].type = 'FLAT';
    tools[1].diameterMm = 6;
    tools[15].type = 'PROBE';
    tools[15].diameterMm = 2;
    const {ctx} = makeCtx(roundedModel);

    // get_tool_table omits T15 from both slots and emptySlots
    const tt = executeCamTool('get_tool_table', {}, ctx).data as any;
    expect(tt.slots.some((s: any) => s.number == 15)).toBe(false);
    expect(tt.emptySlots).not.toContain(15);

    // get_machine_context omits T15 from configuredTools
    const mc = executeCamTool('get_machine_context', {}, ctx).data as any;
    expect(mc.configuredTools.some((t: any) => t.number == 15)).toBe(false);

    // add_operation refuses probe slot and toolType PROBE
    expect(executeCamTool('add_operation', {type: 'face', toolNumber: 15, faceIds: [6]}, ctx).isError).toBe(true);
    expect(executeCamTool('add_operation', {type: 'face', toolDescription: '2mm probe', faceIds: [6]}, ctx).isError).toBe(true);

    // suggest_feeds_speeds refuses probe slot and type PROBE
    expect(executeCamTool('suggest_feeds_speeds', {toolNumber: 15, opType: 'pocket'}, ctx).isError).toBe(true);
    expect(executeCamTool('suggest_feeds_speeds', {type: 'PROBE', diameterMm: 2}, ctx).isError).toBe(true);

    // add_tool / update_tool refuse PROBE type and editing a probe slot
    expect(prepareCamWriteTool('add_tool', {name: '3mm probe', type: 'PROBE', diameterMm: 3}).ok).toBe(false);
    expect(prepareCamWriteTool('update_tool', {number: 15, diameterMm: 3}).ok).toBe(false);
  });
});
