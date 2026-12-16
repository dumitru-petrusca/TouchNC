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

import type {CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {loadManifold} from './nativeCamCommon';
import {effectiveRadiusAtHeight, NativeIpw} from './nativeIpw';

const SETUP: CamGenerateSetupPayload = {
  name: 'Setup 1',
  wcs: 'G54',
  basis: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  originOriented: [0, 0, 0],
  stockShape: 'box',
  workStockBounds: {min: [-30, -25, -15], max: [30, 25, 0]},
  workModelBounds: {min: [-30, -25, -15], max: [30, 25, 0]},
};

describe('NativeIpw in-process stock tracker ([R159])', () => {
  test('FLAT cutter records swept footprint for all z >= zCut, deduplicates layers, and ignores G0 rapids / above-stock moves', async () => {
    const wasm = await loadManifold();
    const ipw = new NativeIpw(wasm, 0);
    const flat10: CamGenerateToolPayload = {number: 1, name: '10mm flat', type: 'FLAT', diameterMm: 10};

    try {
      expect(ipw.isEmpty()).toBe(true);
      expect(ipw.clearedAtZ(-2)).toBeNull();
      expect(ipw.clearedKeyAtZ(-2)).toBe('');

      // G0 rapid across XY + cutting move above stockTop + two identical XY passes at Z=-2 and Z=-5
      ipw.recordOp([
        'G0 Z5',
        'G0 X-20 Y0',      // rapid above stock
        'G0 X20 Y0',       // rapid must NOT remove stock
        'G1 Z1 F200',      // above stockTop -> ignored
        'G1 X25 Y0 F500',  // above stockTop -> ignored
        'G0 X-10 Y0',
        'G1 Z-2 F200',
        'G1 X10 Y0 F800',  // stadium: length 20, radius 5 -> area = 20*10 + pi*25 ≈ 278.54 mm²
        'G0 Z5',
        'G0 X-10 Y0',
        'G1 Z-5 F200',
        'G1 X10 Y0 F800',  // same XY deeper -> bottom-up dedup collapses into 1 layer!
        'G0 Z5',
      ], flat10, SETUP);

      expect(ipw.isEmpty()).toBe(false);
      // Identical XY across Z=-2 and Z=-5 collapses into 1 layer
      expect(ipw.layerCount).toBe(1);

      // Z levels >= -5 all see the same layer key and exact stadium area
      const expectedArea = 20 * 10 + Math.PI * 25;
      expect(ipw.clearedKeyAtZ(-5)).not.toBe('');
      expect(ipw.clearedKeyAtZ(-5)).toBe(ipw.clearedKeyAtZ(-2));
      expect(ipw.clearedKeyAtZ(-5)).toBe(ipw.clearedKeyAtZ(-0.5));

      const atBot = ipw.clearedAtZ(-5)!;
      expect(atBot).not.toBeNull();
      expect(atBot.area()).toBeCloseTo(expectedArea, 0);
      atBot.delete();

      // Below -5.02 nothing is cleared
      expect(ipw.clearedKeyAtZ(-5.1)).toBe('');
      expect(ipw.clearedAtZ(-5.1)).toBeNull();

      // Record a second op deeper/shifted -> cumulative union at Z=-2, only op 2 at Z=-8
      ipw.recordOp([
        'G0 Z5',
        'G0 X0 Y-10',
        'G1 Z-8 F200',
        'G1 X0 Y10 F800',
        'G0 Z5',
      ], flat10, SETUP);

      const atMid = ipw.clearedAtZ(-2)!;
      const atDeep = ipw.clearedAtZ(-8)!;
      expect(atDeep.area()).toBeCloseTo(expectedArea, 0);
      // Cross union of two perpendicular 20x10 stadiums has larger area than one stadium
      expect(atMid.area()).toBeGreaterThan(expectedArea + 100);
      expect(ipw.clearedKeyAtZ(-2)).not.toBe(ipw.clearedKeyAtZ(-8));
      atMid.delete();
      atDeep.delete();
    } finally {
      ipw.dispose();
      // dispose is idempotent
      ipw.dispose();
      expect(ipw.isEmpty()).toBe(true);
    }
  });

  test('WOODRUFF cutter removes material ONLY within [z, z + fluteLengthMm], never above cutter disc', async () => {
    const wasm = await loadManifold();
    const ipw = new NativeIpw(wasm, 0);
    const woodruff: CamGenerateToolPayload = {
      number: 2, name: '12mm woodruff 3mm', type: 'WOODRUFF', diameterMm: 12, fluteLengthMm: 3, shankDiameterMm: 5,
    };

    try {
      ipw.recordOp([
        'G0 Z5',
        'G0 X0 Y0',
        'G0 Z-10', // rapid plunge into pre-existing entry bore (must not clear)
        'G1 X15 Y0 F300', // undercut slot cut at Z = -10 -> clears ONLY [-10, -7]
        'G1 X0 Y0 F300',
        'G0 Z5',
      ], woodruff, SETUP);

      // Inside [z, z + fluteLengthMm] = [-10, -7]: cleared!
      const inSlot = ipw.clearedAtZ(-8.5)!;
      expect(inSlot).not.toBeNull();
      expect(inSlot.area()).toBeCloseTo(15 * 12 + Math.PI * 36, 0);
      inSlot.delete();

      // Strictly above cutter disc (Z = -6.5 > -7 + 0.02): NEVER cleared!
      expect(ipw.clearedAtZ(-6.5)).toBeNull();
      expect(ipw.clearedAtZ(-2)).toBeNull();

      // Strictly below cutter bottom (Z = -10.5): NOT cleared!
      expect(ipw.clearedAtZ(-10.5)).toBeNull();
    } finally {
      ipw.dispose();
    }
  });

  test('BALL and BULL cutters compute effective radius at zQuery - z inside tip height and full radius above', async () => {
    const wasm = await loadManifold();
    const ipw = new NativeIpw(wasm, 0);
    const ball10: CamGenerateToolPayload = {number: 3, name: '10mm ball', type: 'BALL', diameterMm: 10};
    const bull10: CamGenerateToolPayload = {number: 4, name: '10mm bull R2', type: 'BULL', diameterMm: 10, cornerRadiusMm: 2};

    // Analytic effectiveRadiusAtHeight checks
    expect(effectiveRadiusAtHeight({type: 'BALL', diameterMm: 10}, 0)).toBeCloseTo(0, 5);
    expect(effectiveRadiusAtHeight({type: 'BALL', diameterMm: 10}, 2)).toBeCloseTo(4, 5); // sqrt(25 - 9) = 4
    expect(effectiveRadiusAtHeight({type: 'BALL', diameterMm: 10}, 5)).toBeCloseTo(5, 5);
    expect(effectiveRadiusAtHeight({type: 'BULL', diameterMm: 10, cornerRadiusMm: 2}, 0)).toBeCloseTo(3, 5);
    expect(effectiveRadiusAtHeight({type: 'BULL', diameterMm: 10, cornerRadiusMm: 2}, 2)).toBeCloseTo(5, 5);

    try {
      ipw.recordOp([
        'G0 Z5',
        'G0 X0 Y0',
        'G1 Z-8 F200',
        'G1 X10 Y0 F600',
        'G0 Z5',
      ], ball10, SETUP);

      // At z = -8 + 2 = -6, effective radius of 10mm ball (R=5) is 4mm -> stadium area = 10*8 + pi*16 ≈ 130.27
      const atTip = ipw.clearedAtZ(-6)!;
      expect(atTip).not.toBeNull();
      expect(atTip.area()).toBeCloseTo(10 * 8 + Math.PI * 16, 0);
      atTip.delete();

      // Above tip (z = -2 >= -8 + 5 = -3), full radius R=5 -> area = 10*10 + pi*25 ≈ 178.54
      const atBody = ipw.clearedAtZ(-2)!;
      expect(atBody).not.toBeNull();
      expect(atBody.area()).toBeCloseTo(10 * 10 + Math.PI * 25, 0);
      atBody.delete();

      // Separate IPW for BULL cutter (R=5, cornerRadius=2)
      const ipwBull = new NativeIpw(wasm, 0);
      try {
        ipwBull.recordOp([
          'G0 Z5',
          'G0 X0 Y0',
          'G1 Z-6 F200',
          'G1 X10 Y0 F600',
          'G0 Z5',
        ], bull10, SETUP);

        // At z = -6 (h = 0), bull flat bottom has r = 3 -> area = 10*6 + pi*9 ≈ 88.27
        const atFlat = ipwBull.clearedAtZ(-6)!;
        expect(atFlat).not.toBeNull();
        expect(atFlat.area()).toBeCloseTo(10 * 6 + Math.PI * 9, 0);
        atFlat.delete();

        // At z = -3 (h = 3 >= cornerRadius=2), full radius r = 5 -> area = 10*10 + pi*25 ≈ 178.54
        const atFull = ipwBull.clearedAtZ(-3)!;
        expect(atFull).not.toBeNull();
        expect(atFull.area()).toBeCloseTo(10 * 10 + Math.PI * 25, 0);
        atFull.delete();
      } finally {
        ipwBull.dispose();
      }
    } finally {
      ipw.dispose();
    }
  });
});
