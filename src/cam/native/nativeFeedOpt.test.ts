/**
 * @jest-environment node
 */
jest.mock('virtual:manifold-wasm', () => ({
  __esModule: true,
  default: require('fs').readFileSync(require('path').join(process.cwd(), 'node_modules/manifold-3d/manifold.wasm')).toString('base64'),
}), {virtual: true});

jest.mock('manifold-3d', () => {
  const fsMod = require('fs');
  const pathMod = require('path');
  const urlMod = require('url');
  const file = pathMod.join(process.cwd(), 'node_modules/manifold-3d/manifold.js');
  const src = (fsMod.readFileSync(file, 'utf8') as string)
    .split('import.meta.url').join(JSON.stringify(urlMod.pathToFileURL(file).href))
    .replace('await import("module")', '({createRequire: () => __require})')
    .replace(/export default Module;\s*$/, 'return Module;');
  const Module = new Function('__require', src)(require);
  return {__esModule: true, default: Module};
});

import fs from 'fs';
import path from 'path';
import {Coordinate} from '../../events/eventbus';
import {buildStepModel} from '../../step/stepModel';
import {buildModel, MoveKind} from '../../toolpath/gcodeModel';
import {simulateGrid} from '../../toolpath/heightGrid';
import {estimateJobTime} from '../../toolpath/jobTime';
import {validateProgram} from '../../toolpath/validate';
import {readEmbeddedPlan} from '../camEmbed';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {simulatePlanOperations} from '../camGenerator';
import {feedOptOptions, FEED_OPT_DEFAULTS, optimizeOpFeeds, setupStockBox} from './nativeFeedOpt';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs = require('occt-import-js');
const BODY_STEP = path.resolve(process.cwd(), 'models/Body.STEP');

const setup: CamGenerateSetupPayload = {
  name: 'Setup 1', wcs: 'G54',
  basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  originOriented: [0, 0, 0],
  stockShape: 'box',
  workStockBounds: {min: [0, 0, -10], max: [60, 30, 0]},
  workModelBounds: {min: [0, 0, -10], max: [60, 30, 0]},
};
const tool: CamGenerateToolPayload = {number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6, fluteLengthMm: 20};

/** A full-width slot (heavy, ~84 W) along Y=10, then a 1 mm side cut (light, ~14 W) back along Y=11. */
const slotThenSide = [
  'G0 Z5.000',
  'G0 X-5.000 Y10.000',
  'G1 Z-2.000 F200',
  'G1 X30.000 F600',
  'G1 Y11.000',
  'G1 X-5.000',
  'G0 Z5.000',
];

function feeds(lines: string[]): number[] {
  return lines.map(l => l.match(/F(\d+(?:\.\d+)?)/)).filter((m): m is RegExpMatchArray => !!m).map(m => Number(m[1]));
}

function program(lines: string[]): string {
  return ['(TOOL T1 TYPE=FLAT D=6.000 FL=20.000)', 'G21 G90 G17', 'M3 S10000', ...lines, 'M5', 'M30'].join('\n');
}

describe('nativeFeedOpt ([R172])', () => {
  test('[R172] options: off by default; p75, 50–100 % (reduce only) unless set; watt target overrides', () => {
    const op = {id: 1, name: 'Op', type: 'pocket', toolNumber: 1, faceIds: [], edgeFaces: [], side: 'inside', cutDirection: 'climb'} as CamGenerateOpPayload;
    expect(feedOptOptions(op)).toBeNull();
    expect(feedOptOptions({...op, feedOptimize: true})).toMatchObject({target: 'p75', minFactor: 0.5, maxFactor: 1, segmentMm: 1});
    expect(feedOptOptions({...op, feedOptimize: true, feedOptTarget: 'median', feedOptTargetW: 120, feedOptMinPercent: 30, feedOptMaxPercent: 150, feedOptKc: 2}))
      .toMatchObject({target: 120, minFactor: 0.3, maxFactor: 1.5, kc: 2});
    expect(setupStockBox({...setup, stockShape: 'tube', stockInnerDiameterMm: 10})).toMatchObject({round: true, inner: 10});
  });

  test('[R172] slows the heavy slot to the target power, never below the minimum or above F, and leaves the light side cut alone', () => {
    const res = optimizeOpFeeds(slotThenSide, tool, setup, [], {...FEED_OPT_DEFAULTS, target: 20, minFactor: 0.2});
    const out = res.lines;
    // reduce only and clamped
    for (const f of feeds(out).filter(f => f != 200)) {
      expect(f).toBeLessThanOrEqual(600);
      expect(f).toBeGreaterThanOrEqual(120);
    }
    expect(res.report.changed).toBeGreaterThan(0);
    expect(res.report.peakAfterW).toBeLessThan(res.report.peakBeforeW);
    expect(res.report.secondsAfter).toBeGreaterThan(res.report.secondsBefore);
    // the path is the same: same end points, same total XY length
    const m0 = buildModel(program(slotThenSide), new Coordinate(0, 0, 25));
    const m1 = buildModel(program(out), new Coordinate(0, 0, 25));
    const len = (m: typeof m0) => m.moves.reduce((a, mv) => a + Math.hypot(mv.x1 - mv.x0, mv.y1 - mv.y0), 0);
    expect(len(m1)).toBeCloseTo(len(m0), 3);
    const last = (m: typeof m0) => m.moves[m.moves.length - 1];
    expect([last(m1).x1, last(m1).y1, last(m1).z1]).toEqual([last(m0).x1, last(m0).y1, last(m0).z1]);
    // the slot is cut slower than the side cut; segments are at most 1 mm
    const slot = m1.moves.filter(mv => mv.kind != MoveKind.Rapid && Math.abs(mv.y0 - 10) < 1e-6 && Math.abs(mv.y1 - 10) < 1e-6 && mv.x1 > 1);
    const side = m1.moves.filter(mv => mv.kind != MoveKind.Rapid && Math.abs(mv.y0 - 11) < 1e-6 && Math.abs(mv.y1 - 11) < 1e-6);
    expect(Math.min(...slot.map(mv => mv.feed!))).toBeLessThan(600);
    expect(side.every(mv => mv.feed == 600)).toBe(true);
    // the reloaded program simulates to a lower peak
    const sim = (text: string) => {
      const m = buildModel(text, new Coordinate(0, 0, 25));
      return simulateGrid(m, setupStockBox(setup), {loads: true});
    };
    return Promise.all([sim(program(slotThenSide)), sim(program(out))]).then(([a, b]) => {
      const peak = (s: typeof a) => Math.max(...Array.from(s.load!.power));
      expect(peak(b)).toBeLessThan(peak(a) * 0.5);
    });
  });

  test('[R172] speeds light segments up only when the maximum is above 100 %', () => {
    const reduce = optimizeOpFeeds(slotThenSide, tool, setup, [], {...FEED_OPT_DEFAULTS, target: 'p75'});
    expect(Math.max(...feeds(reduce.lines))).toBeLessThanOrEqual(600);
    const boost = optimizeOpFeeds(slotThenSide, tool, setup, [], {...FEED_OPT_DEFAULTS, target: 'p75', maxFactor: 1.5});
    expect(Math.max(...feeds(boost.lines))).toBeGreaterThan(600);
    expect(Math.max(...feeds(boost.lines))).toBeLessThanOrEqual(900);
  });

  test('[R172] arcs are split into exact sub-arcs: valid G2/G3 radii, no validator errors', () => {
    const arcLines = [
      'G0 Z5.000',
      'G0 X10.000 Y15.000',
      'G1 Z-3.000 F200',
      'G2 X50.000 Y15.000 I20.000 J0.000 F600',
      'G1 X50.000 Y20.000',
      'G3 X10.000 Y20.000 I-20.000 J0.000',
      'G0 Z5.000',
    ];
    const res = optimizeOpFeeds(arcLines, tool, setup, [], {...FEED_OPT_DEFAULTS, target: 'median'});
    expect(res.report.changed).toBeGreaterThan(0);
    const text = program(res.lines);
    const m = buildModel(text, new Coordinate(0, 0, 25));
    expect(m.badArcs).toEqual([]);
    const errors = validateProgram(text, m, setupStockBox(setup)).filter(i => i.severity == 'error');
    expect(errors).toEqual([]);
    // every point of the optimized path lies on the original circles
    // sub-arc end points stay on the original circles (centres move < 0.05 mm from 3-decimal rounding)
    const arcs = m.moves.filter(mv => mv.arc);
    expect(arcs.length).toBeGreaterThan(2);
    for (const mv of arcs) {
      const cy = Math.abs(mv.arc!.cy - 15) < Math.abs(mv.arc!.cy - 20) ? 15 : 20;
      expect(Math.abs(mv.arc!.cy - cy)).toBeLessThan(0.05);
      expect(Math.abs(mv.arc!.cx - 30)).toBeLessThan(0.05);
      expect(Math.hypot(mv.x1 - 30, mv.y1 - cy)).toBeCloseTo(20, 2);
    }
  });

  test('[E108] [R172] Body.STEP embedded Op 1 with feed optimization: lower peak / median, about the same cycle time, no faster than F, no gouge', async () => {
    if (!fs.existsSync(BODY_STEP)) return;
    const bytes = new Uint8Array(fs.readFileSync(BODY_STEP));
    const occt = await occtImportJs();
    const model = buildStepModel(occt.ReadStepFile(bytes, {linearUnit: 'millimeter'}), 'Body.STEP', 'local');
    const embedded = readEmbeddedPlan(bytes, model);
    expect(embedded.status).toBe('ok');
    if (embedded.status != 'ok') return;
    const run = async (feedOptimize: boolean) => {
      const plan = {...embedded.plan, operations: [{...embedded.plan.operations[0], feedOptimize}]};
      const sim = await simulatePlanOperations(plan, plan.operations, model, bytes, {
        gougeCheck: true, simulate: (m, s) => simulateGrid(m, s, {loads: true}),
      });
      if (!sim.ok) throw new Error(sim.error);
      const load = sim.stockMesh.load!;
      const cut = sim.gcodeModel.moves.map((_, i) => i).filter(i => load.volume[i] >= 0.5 && load.power[i] > 0);
      cut.sort((a, b) => load.power[a] - load.power[b]);
      const total = cut.reduce((a, i) => a + load.seconds[i], 0);
      let acc = 0, median = 0;
      for (const i of cut) {
        acc += load.seconds[i];
        if (acc >= total / 2) {
          median = load.power[i];
          break;
        }
      }
      return {
        sim, peak: load.power[cut[cut.length - 1]], median,
        seconds: estimateJobTime(sim.gcodeModel, {x: 5000, y: 5000, z: 5000}).total,
      };
    };
    // without feed optimization ([E106]): peak 40.5 W, peak / median 1.28, 5:34
    const on = await run(true);
    expect(on.sim.gouge?.operations?.[0]?.volumeMm3).toBe(0);
    expect(on.peak).toBeLessThan(38);
    expect(on.peak / on.median).toBeLessThanOrEqual(1.2);
    expect(on.seconds).toBeLessThanOrEqual(334 * 1.05);
    const onLoad = on.sim.stockMesh.load!;
    const cutFeeds = on.sim.gcodeModel.moves.filter((m, i) => m.kind != MoveKind.Rapid && onLoad.volume[i] > 0).map(m => m.feed ?? 0);
    expect(Math.max(...cutFeeds)).toBeLessThanOrEqual(400);
    expect(Math.min(...cutFeeds)).toBeGreaterThanOrEqual(200);
    expect(on.sim.opResults?.[0]?.message).toMatch(/Feed optimized to \d+ W \(P75\)/);
  }, 90_000);
});
