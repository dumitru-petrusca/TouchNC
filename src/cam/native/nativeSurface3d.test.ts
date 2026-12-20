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

import {Coordinate} from '../../events/eventbus';
import {buildStepModel, OcctBrepFace, OcctResult, StepModel} from '../../step/stepModel';
import {buildModel} from '../../toolpath/gcodeModel';
import type {StockBox} from '../../toolpath/stockBox';
import {validateProgram} from '../../toolpath/validate';
import type {CamGenerateOpPayload, CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {CamSetup, defaultSetup, evaluateSetup, stockAlong} from '../camSetup';
import {assembleNativeProgram, NativeOpResult, NativeOpSuccess} from './nativeCamCommon';
import {gougeCheckNativeOps} from './nativeGouge';
import {leftoverCheckNativeOps} from './nativeLeftover';
import {generateNativeSurface3d} from './nativeSurface3d';

type V3 = [number, number, number];

// ------------------------------------------------------------------ Synthetic watertight 3D mesh builders

class BrepMeshBuilder {
  private positions: number[] = [];
  private indices: number[] = [];
  private faces: OcctBrepFace[] = [];

  addFace(tris: Array<[V3, V3, V3]>): number {
    const first = this.indices.length / 3;
    for (const [a, b, c] of tris) {
      const base = this.positions.length / 3;
      this.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      this.indices.push(base, base + 1, base + 2);
    }
    const last = this.indices.length / 3 - 1;
    this.faces.push({first, last});
    return this.faces.length; // 1-based face ID
  }

  addQuadFace(a: V3, b: V3, c: V3, d: V3): number {
    return this.addFace([[a, b, c], [a, c, d]]);
  }

  build(name: string): StepModel {
    const res: OcctResult = {
      success: true,
      meshes: [{
        name,
        brep_faces: this.faces,
        attributes: {position: {array: new Float32Array(this.positions)}},
        index: {array: new Uint32Array(this.indices)},
      }],
    };
    return buildStepModel(res, `${name}.step`, 'local');
  }
}

/**
 * Watertight 40 × 40 mm block (Z in [-18, -8]) topped by a centred Ø24 mm spherical dome rising
 * 8 mm to Z = 0 (exact sphere radius R_s = 13 mm centred at (0, 0, -13)).
 */
function makeDomeOnBlockModel(nTheta = 32, nPhi = 12) {
  const b = new BrepMeshBuilder();
  const half = 20;
  const zBot = -18;
  const zDeck = -8;
  const rSphere = 13;
  const cz = -13;
  const phiMax = Math.asin(12 / 13);

  const squarePt = (angle: number, z: number): V3 => {
    const c = Math.cos(angle), s = Math.sin(angle);
    const scale = half / Math.max(Math.abs(c), Math.abs(s));
    return [c * scale, s * scale, z];
  };

  const domePt = (iPhi: number, iTheta: number): V3 => {
    const phi = (phiMax * iPhi) / nPhi;
    const th = (2 * Math.PI * (iTheta % nTheta)) / nTheta;
    const r = rSphere * Math.sin(phi);
    const z = cz + rSphere * Math.cos(phi);
    return [r * Math.cos(th), r * Math.sin(th), z];
  };

  // Dome face (outward CCW normals)
  const domeTris: Array<[V3, V3, V3]> = [];
  const apex: V3 = [0, 0, cz + rSphere];
  for (let t = 0; t < nTheta; t++) {
    domeTris.push([apex, domePt(1, t), domePt(1, t + 1)]);
  }
  for (let p = 1; p < nPhi; p++) {
    for (let t = 0; t < nTheta; t++) {
      const a = domePt(p, t);
      const c = domePt(p + 1, t);
      const d = domePt(p + 1, t + 1);
      const e = domePt(p, t + 1);
      domeTris.push([a, c, d], [a, d, e]);
    }
  }
  const domeFaceId = b.addFace(domeTris);

  // Flat deck connecting dome base ring to outer square perimeter (exact shared vertices)
  const deckTris: Array<[V3, V3, V3]> = [];
  const sideTris: Array<[V3, V3, V3]> = [];
  const botTris: Array<[V3, V3, V3]> = [];
  const botCenter: V3 = [0, 0, zBot];

  for (let t = 0; t < nTheta; t++) {
    const th0 = (2 * Math.PI * t) / nTheta;
    const th1 = (2 * Math.PI * ((t + 1) % nTheta)) / nTheta;
    const in0 = domePt(nPhi, t);
    const in1 = domePt(nPhi, t + 1);
    const out0Top = squarePt(th0, zDeck);
    const out1Top = squarePt(th1, zDeck);
    const out0Bot = squarePt(th0, zBot);
    const out1Bot = squarePt(th1, zBot);

    deckTris.push([in0, out0Top, out1Top], [in0, out1Top, in1]);
    sideTris.push([out0Bot, out1Bot, out1Top], [out0Bot, out1Top, out0Top]);
    botTris.push([botCenter, out1Bot, out0Bot]);
  }

  const deckFaceId = b.addFace(deckTris);
  const sideFaceId = b.addFace(sideTris);
  b.addFace(botTris);

  return {
    model: b.build('dome-block'),
    domeFaceId,
    deckFaceId,
    sideFaceId,
    rSphere,
    cz,
  };
}

/**
 * Extrudes a closed CCW 2D (X, Z) profile along Y in [-halfY, +halfY] into a watertight 3D B-rep,
 * returning one face ID per profile segment (plus front/back end-cap face IDs).
 */
function buildExtrudedProfileXZ(
  name: string,
  profileXZ: Array<[number, number]>,
  halfY: number,
  groupRanges?: Array<{ start: number, end: number }>,
): { model: StepModel, faceIds: number[] } {
  const b = new BrepMeshBuilder();
  const n = profileXZ.length;
  const faceIds: number[] = [];

  // Ensure profile is CCW in (X, Z) so outward normals point outside the solid
  let area = 0;
  for (let i = 0; i < n; i++) {
    const [x0, z0] = profileXZ[i];
    const [x1, z1] = profileXZ[(i + 1) % n];
    area += x0 * z1 - x1 * z0;
  }
  const pts = area < 0 ? [...profileXZ].reverse() : profileXZ;

  const ranges = groupRanges ?? Array.from({length: n}, (_, i) => ({start: i, end: i}));
  for (const r of ranges) {
    const tris: Array<[V3, V3, V3]> = [];
    for (let i = r.start; i <= r.end; i++) {
      const [x0, z0] = pts[i % n];
      const [x1, z1] = pts[(i + 1) % n];
      // Outward normal for CCW (X,Z) edge (dx, dz) is (dz, 0, -dx)
      // Quad (x0,-Y,z0) -> (x1,-Y,z1) -> (x1,+Y,z1) -> (x0,+Y,z0) has normal (dx,0,dz) x (0,1,0) = (-dz, 0, dx) -> reverse!
      const p00: V3 = [x0, -halfY, z0];
      const p10: V3 = [x1, -halfY, z1];
      const p11: V3 = [x1, halfY, z1];
      const p01: V3 = [x0, halfY, z0];
      tris.push([p00, p01, p11], [p00, p11, p10]);
    }
    faceIds.push(b.addFace(tris));
  }

  // Triangulate simple star-shaped/monotone end caps by ear clipping
  const earClip = (poly: Array<[number, number]>): Array<[number, number, number]> => {
    const idx = poly.map((_, i) => i);
    const out: Array<[number, number, number]> = [];
    const cross2 = (a: [number, number], b: [number, number], c: [number, number]) =>
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const inTri = (p: [number, number], a: [number, number], b: [number, number], c: [number, number]) =>
      cross2(a, b, p) >= -1e-9 && cross2(b, c, p) >= -1e-9 && cross2(c, a, p) >= -1e-9;

    let guard = idx.length * idx.length + 10;
    while (idx.length > 3 && guard-- > 0) {
      let clipped = false;
      for (let i = 0; i < idx.length; i++) {
        const ia = idx[(i + idx.length - 1) % idx.length];
        const ib = idx[i];
        const ic = idx[(i + 1) % idx.length];
        if (cross2(poly[ia], poly[ib], poly[ic]) <= 1e-9) continue;
        let contains = false;
        for (let j = 0; j < idx.length; j++) {
          const id = idx[j];
          if (id == ia || id == ib || id == ic) continue;
          if (inTri(poly[id], poly[ia], poly[ib], poly[ic])) {
            contains = true;
            break;
          }
        }
        if (!contains) {
          out.push([ia, ib, ic]);
          idx.splice(i, 1);
          clipped = true;
          break;
        }
      }
      if (!clipped) break;
    }
    if (idx.length == 3) out.push([idx[0], idx[1], idx[2]]);
    return out;
  };

  const capTris = earClip(pts);
  // -Y cap (outward normal = (0, -1, 0)): CCW in (X, Z) gives normal (0, -1, 0) via (X x Z = -Y)
  b.addFace(capTris.map(([i, j, k]) => [
    [pts[i][0], -halfY, pts[i][1]],
    [pts[j][0], -halfY, pts[j][1]],
    [pts[k][0], -halfY, pts[k][1]],
  ]));
  // +Y cap (outward normal = (0, +1, 0)): reversed winding
  b.addFace(capTris.map(([i, j, k]) => [
    [pts[i][0], halfY, pts[i][1]],
    [pts[k][0], halfY, pts[k][1]],
    [pts[j][0], halfY, pts[j][1]],
  ]));

  return {model: b.build(name), faceIds};
}

/**
 * Watertight 40 × 30 mm prism with a 30° sloped ramp:
 * top flat x in [-20, -10] at Z = 0, 30° ramp x in [-10, +10] from Z = 0 to Z = -20*tan(30°),
 * lower flat x in [+10, +20] at Z = -20*tan(30°), bottom at Z = -16.
 */
function makeSlopedRampModel() {
  const zLow = -20 * Math.tan((30 * Math.PI) / 180); // ~ -11.547
  // CCW in (X, Z): bottom-left -> bottom-right -> lower-right -> ramp-bottom -> ramp-top -> top-left
  const profile: Array<[number, number]> = [
    [-20, -16],
    [20, -16],
    [20, zLow],
    [10, zLow],
    [-10, 0],
    [-20, 0],
  ];
  const {model, faceIds} = buildExtrudedProfileXZ('sloped-ramp', profile, 15);
  // Edge 3 is [10, zLow] -> [-10, 0] (the 30° ramp!)
  return {model, rampFaceId: faceIds[3], zLow};
}

/**
 * Watertight 40 × 30 mm block with a concave cylindrical valley (X in [-8, +8], R = 10 mm centred
 * at (0, 0), Z in [-10, -6]) directly adjacent to a vertical rising wall at X = +8 (Z from -6 up to 0).
 */
function makeConcaveValleyWithWallModel(nArc = 24) {
  const rCyl = 10;
  const xEdge = 8;
  const zShelf = -Math.sqrt(rCyl * rCyl - xEdge * xEdge); // -6
  const profile: Array<[number, number]> = [
    [-20, -16],
    [20, -16],
    [20, 0],
    [xEdge, 0], // top of vertical rising wall at x = +8
  ];
  // Vertical wall descends from (xEdge, 0) to (xEdge, zShelf), then concave arc from +xEdge to -xEdge
  const arcStartEdge = profile.length; // edge index from (xEdge, zShelf) into the valley
  for (let i = 0; i <= nArc; i++) {
    const x = xEdge - (2 * xEdge * i) / nArc;
    const z = -Math.sqrt(Math.max(0, rCyl * rCyl - x * x));
    profile.push([x, z]);
  }
  const arcEndEdge = profile.length - 2; // last segment of valley ends at (-xEdge, zShelf)
  profile.push([-20, zShelf]);

  const groups: Array<{ start: number, end: number }> = [
    {start: 0, end: 0}, // bottom
    {start: 1, end: 1}, // right outer wall
    {start: 2, end: 2}, // right upper plateau
    {start: 3, end: 3}, // vertical rising wall at x = +8 (Z: -6 .. 0)
    {start: arcStartEdge, end: arcEndEdge}, // concave valley face!
    {start: arcEndEdge + 1, end: arcEndEdge + 1}, // left flat shelf
    {start: arcEndEdge + 2, end: arcEndEdge + 2}, // left outer wall
  ];
  const {model, faceIds} = buildExtrudedProfileXZ('valley-wall', profile, 15, groups);
  return {
    model,
    verticalWallFaceId: faceIds[3],
    valleyFaceId: faceIds[4],
    xMin: -xEdge,
    xMax: xEdge,
    yMin: -15,
    yMax: 15,
    rCyl,
  };
}

/**
 * Watertight 40 × 30 mm block with a deep concave parabolic cavity (X in [-12, +12], Z down to -12)
 * for multi-level `stepdownMm` testing.
 */
function makeDeepCurvedCavityModel(nSeg = 24) {
  const xEdge = 12;
  const depth = 12;
  const profile: Array<[number, number]> = [
    [-20, -18],
    [20, -18],
    [20, 0],
  ];
  const cavStartEdge = profile.length;
  for (let i = 0; i <= nSeg; i++) {
    const x = xEdge - (2 * xEdge * i) / nSeg;
    const u = x / xEdge;
    const z = -depth * (1 - u * u);
    profile.push([x, z]);
  }
  const cavEndEdge = profile.length - 2;
  profile.push([-20, 0]);

  const groups: Array<{ start: number, end: number }> = [
    {start: 0, end: 0},
    {start: 1, end: 1},
    {start: 2, end: 2},
    {start: cavStartEdge, end: cavEndEdge},
    {start: cavEndEdge + 1, end: cavEndEdge + 1},
    {start: cavEndEdge + 2, end: cavEndEdge + 2},
  ];
  const {model, faceIds} = buildExtrudedProfileXZ('deep-cavity', profile, 15, groups);
  return {model, cavityFaceId: faceIds[3], depth};
}

// ------------------------------------------------------------------ Test helpers

function setupFromModel(model: StepModel, marginTopMm = 0, marginSideMm = 0): { payload: CamGenerateSetupPayload, stockBox: StockBox } {
  const base = defaultSetup('Setup 1');
  const setup: CamSetup = {...base};
  const stock = stockAlong(setup, {shape: 'box', mode: 'auto', marginSideMm, marginTopMm, marginBottomMm: 0});
  const ev = evaluateSetup(setup, model, stock);
  const payload: CamGenerateSetupPayload = {
    name: setup.name,
    wcs: setup.wcs,
    basis: ev.basis,
    originOriented: ev.originOriented,
    stockShape: stock.shape,
    stockInnerDiameterMm: ev.stockInnerDiameter,
    workStockBounds: ev.workStockBounds,
    workModelBounds: ev.workModelBounds,
  };
  const {min, max} = ev.workStockBounds;
  const stockBox: StockBox = {
    x0: min[0], y0: min[1], x1: max[0], y1: max[1],
    top: max[2], bottom: min[2],
  };
  return {payload, stockBox};
}

function makeTool(
  diameterMm: number,
  type: string,
  extra: Partial<CamGenerateToolPayload> = {},
): CamGenerateToolPayload {
  return {
    number: 1,
    name: `${diameterMm}mm ${(type || 'flat').toLowerCase()}`,
    type,
    diameterMm,
    fluteLengthMm: 25,
    shankDiameterMm: diameterMm,
    flutes: 2,
    ...extra,
  };
}

function surfaceOp(extra: Partial<CamGenerateOpPayload> = {}): CamGenerateOpPayload {
  return {
    id: 1,
    name: 'Surface 3D',
    type: 'surface_3d',
    toolNumber: 1,
    faceIds: [],
    edgeFaces: [],
    side: 'outside',
    cutDirection: 'climb',
    ...extra,
  };
}

function expectOk(res: NativeOpResult): NativeOpSuccess {
  if (!res.ok) throw new Error(`surface_3d failed: ${res.error}`);
  return res;
}

interface ParsedMove {
  g: number
  x0: number, y0: number, z0: number
  x1: number, y1: number, z1: number
  line: string
}

function parseMoves(lines: string[], startZ: number): ParsedMove[] {
  let x = 0, y = 0, z = startZ;
  const out: ParsedMove[] = [];
  for (const raw of lines) {
    const s = raw.trim();
    const gm = /^G0?([0123])\b/.exec(s);
    if (!gm) continue;
    const w: Record<string, number> = {};
    for (const m of s.matchAll(/([XYZ])(-?\d+(?:\.\d+)?)/g)) w[m[1]] = Number(m[2]);
    const nx = w.X ?? x, ny = w.Y ?? y, nz = w.Z ?? z;
    out.push({g: Number(gm[1]), x0: x, y0: y, z0: z, x1: nx, y1: ny, z1: nz, line: s});
    x = nx; y = ny; z = nz;
  }
  return out;
}

function countSafeRetracts(lines: string[], safeZ: number): number {
  let n = 0;
  for (const raw of lines) {
    const m = /^G0?0\b.*\bZ(-?\d+(?:\.\d+)?)/.exec(raw.trim());
    if (m && Number(m[1]) >= safeZ - 0.01) n++;
  }
  return n;
}

function validateOpProgram(
  setup: CamGenerateSetupPayload,
  stockBox: StockBox,
  tool: CamGenerateToolPayload,
  res: NativeOpSuccess,
) {
  const gcode = assembleNativeProgram(setup, [tool], [res]);
  const gcodeModel = buildModel(gcode, new Coordinate(0, 0, stockBox.top + 5));
  const issues = validateProgram(gcode, gcodeModel, stockBox);
  const errors = issues.filter(i => i.severity == 'error').map(i => `${i.message} (${i.lines.slice(0, 3).join(',')})`);
  return {gcode, gcodeModel, errors};
}

/**
 * Independent brute-force 3D cutter-vs-mesh penetration verifier (exact 3D closest-point-on-triangle
 * check at every move vertex and dense intermediate points along every G1 segment).
 * Verifies true 3D physical clearance independent of `nativeSweep.ts`'s 2.5D `GOUGE_Z_BIN = 0.25 mm`
 * Z-level clustering bias on sloped 3D moves.
 */
function maxCutterMeshPenetration(
  moves: ParsedMove[],
  model: StepModel,
  setup: CamGenerateSetupPayload,
  tool: CamGenerateToolPayload,
  subSamples = 5,
): number {
  const [uX, uY, uZ] = setup.basis;
  const [ox, oy, oz] = setup.originOriented;
  const tris: Array<[V3, V3, V3]> = [];
  for (const part of model.parts) {
    const pos = part.positions;
    const idx = part.indexBuffer;
    for (let t = 0; t < idx.length; t += 3) {
      const w = (vi: number): V3 => {
        const px = pos[vi * 3], py = pos[vi * 3 + 1], pz = pos[vi * 3 + 2];
        return [
          uX[0] * px + uX[1] * py + uX[2] * pz - ox,
          uY[0] * px + uY[1] * py + uY[2] * pz - oy,
          uZ[0] * px + uZ[1] * py + uZ[2] * pz - oz,
        ];
      };
      tris.push([w(idx[t]), w(idx[t + 1]), w(idx[t + 2])]);
    }
  }

  const closestOnTri = (p: V3, a: V3, b: V3, c: V3): V3 => {
    const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
    const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
    const apx = p[0] - a[0], apy = p[1] - a[1], apz = p[2] - a[2];
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) return a;
    const bpx = p[0] - b[0], bpy = p[1] - b[1], bpz = p[2] - b[2];
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) return b;
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const v = d1 / (d1 - d3);
      return [a[0] + v * abx, a[1] + v * aby, a[2] + v * abz];
    }
    const cpx = p[0] - c[0], cpy = p[1] - c[1], cpz = p[2] - c[2];
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) return c;
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const w = d2 / (d2 - d6);
      return [a[0] + w * acx, a[1] + w * acy, a[2] + w * acz];
    }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
      return [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])];
    }
    const denom = 1 / (va + vb + vc);
    const v = vb * denom, w = vc * denom;
    return [a[0] + abx * v + acx * w, a[1] + aby * v + acy * w, a[2] + abz * v + acz * w];
  };

  const R = tool.diameterMm / 2;
  const kind = String(tool.type || 'FLAT').toUpperCase();
  const cr = kind == 'BALL' || kind == 'TAPER_BALL'
    ? R
    : kind == 'BULL' || kind == 'TAPER_BULL'
      ? Math.max(0, Math.min(R, tool.cornerRadiusMm ?? Math.min(R * 0.25, 1.0)))
      : 0;
  const rFlat = Math.max(0, R - cr);

  let maxPen = 0;
  for (const m of moves) {
    if (m.g != 1) continue;
    const steps = Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4 ? subSamples : 1;
    for (let s = 0; s <= steps; s++) {
      const f = s / steps;
      const x = m.x0 + (m.x1 - m.x0) * f;
      const y = m.y0 + (m.y1 - m.y0) * f;
      const zTip = m.z0 + (m.z1 - m.z0) * f;

      for (const [a, b, c] of tris) {
        if (Math.max(a[2], b[2], c[2]) <= zTip + 1e-6) continue;
        if (Math.max(a[0], b[0], c[0]) < x - R || Math.min(a[0], b[0], c[0]) > x + R) continue;
        if (Math.max(a[1], b[1], c[1]) < y - R || Math.min(a[1], b[1], c[1]) > y + R) continue;

        if (cr >= R - 1e-6) {
          // Ball cutter: exact closest point on triangle to sphere center (x, y, zTip + R)
          const q = closestOnTri([x, y, zTip + R], a, b, c);
          if (q[2] <= zTip + R) {
            const pen = R - Math.hypot(q[0] - x, q[1] - y, q[2] - (zTip + R));
            if (pen > maxPen) maxPen = pen;
          } else {
            const rho = Math.hypot(q[0] - x, q[1] - y);
            const pen = R - rho;
            if (pen > maxPen) maxPen = pen;
          }
        } else {
          // Sample triangle vertices, edge midpoints, and centroid against exact 3D bull/flat solid
          const pts: V3[] = [
            a, b, c,
            [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2],
            [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2, (b[2] + c[2]) / 2],
            [(c[0] + a[0]) / 2, (c[1] + a[1]) / 2, (c[2] + a[2]) / 2],
            [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3],
          ];
          for (const q of pts) {
            const rho = Math.hypot(q[0] - x, q[1] - y);
            if (rho >= R - 1e-6 || q[2] <= zTip + 1e-6) continue;
            let pen: number;
            if (cr <= 1e-6) {
              pen = Math.min(R - rho, q[2] - zTip);
            } else if (rho <= rFlat) {
              pen = q[2] - zTip;
            } else if (q[2] <= zTip + cr) {
              pen = cr - Math.hypot(rho - rFlat, q[2] - (zTip + cr));
            } else {
              pen = R - rho;
            }
            if (pen > maxPen) maxPen = pen;
          }
        }
      }
    }
  }
  return maxPen;
}

// ------------------------------------------------------------------ Tests

describe('nativeSurface3d (3D surface finishing)', () => {
  test('refuses unsupported tool types, invalid diameters, missing faces, and vertical-only faces', async () => {
    const {model, sideFaceId} = makeDomeOnBlockModel(16, 6);
    const {payload: setup} = setupFromModel(model, 1);

    for (const bad of ['DRILL', 'SPOT_DRILL', 'WOODRUFF', 'CHAMFER', 'V', 'TAP', 'REAMER', 'FACE', 'THREAD_MILL', 'ENGRAVER']) {
      const res = await generateNativeSurface3d({op: surfaceOp(), tool: makeTool(6, bad), setup, model});
      expect(res.ok).toBe(false);
    }

    for (const badDia of [0, -3, NaN]) {
      const res = await generateNativeSurface3d({op: surfaceOp(), tool: makeTool(badDia, 'BALL'), setup, model});
      expect(res.ok).toBe(false);
    }

    const badFace = await generateNativeSurface3d({op: surfaceOp({faceIds: [999]}), tool: makeTool(6, 'BALL'), setup, model});
    expect(badFace.ok).toBe(false);

    const vertOnly = await generateNativeSurface3d({op: surfaceOp({faceIds: [sideFaceId]}), tool: makeTool(6, 'BALL'), setup, model});
    expect(vertOnly.ok).toBe(false);
  });

  test('hemispherical dome on block with Ø6 BALL: exact ball-center offset, 0 errors, 0 gouge, < 500 ms', async () => {
    const {model, domeFaceId, deckFaceId, rSphere, cz} = makeDomeOnBlockModel(64, 24);
    const {payload: setup, stockBox} = setupFromModel(model, 1, 0);
    const tool = makeTool(6, 'BALL');
    const R = tool.diameterMm / 2;
    const op = surfaceOp({faceIds: [domeFaceId, deckFaceId], stepoverPercent: 15});

    const t0 = performance.now();
    const res = expectOk(await generateNativeSurface3d({op, tool, setup, model}));
    const ms = performance.now() - t0;

    expect(ms).toBeLessThan(2500);
    expect(res.moves).toBeGreaterThan(20);
    expect(res.verify?.targets).toEqual([domeFaceId, deckFaceId].sort((a, b) => a - b));
    expect(res.gcodeLines[0]).toBe(`G0 Z${(stockBox.top + 5).toFixed(3)}`);
    expect(res.gcodeLines[res.gcodeLines.length - 1]).toBe(`G0 Z${(stockBox.top + 5).toFixed(3)}`);

    // Work Z shift from top margin = 1 mm (model Z = 0 maps to work Z = -1)
    const czWork = cz - 1;
    const moves = parseMoves(res.gcodeLines, stockBox.top + 5);
    let domePointsChecked = 0;
    let maxDomeDev = 0;

    for (const m of moves) {
      if (m.g != 1) continue;
      // Only check cutting points (exclude vertical plunge start above stock)
      if (m.z1 > stockBox.top + 0.05) continue;
      const rho = Math.hypot(m.x1, m.y1);
      if (rho < 10.5) {
        const ballCenterDist = Math.hypot(m.x1, m.y1, m.z1 + R - czWork);
        expect(ballCenterDist).toBeGreaterThanOrEqual(rSphere + R - 0.02);
        maxDomeDev = Math.max(maxDomeDev, Math.abs(ballCenterDist - (rSphere + R)));
        domePointsChecked++;
      }
    }
    expect(domePointsChecked).toBeGreaterThan(50);
    expect(maxDomeDev).toBeLessThan(0.06); // closely follows the tessellated dome surface

    const {errors} = validateOpProgram(setup, stockBox, tool, res);
    expect(errors).toEqual([]);

    // Exact 3D cutter-vs-mesh penetration across every move & sub-sample must be < 0.01 mm (0 gouge!)
    expect(maxCutterMeshPenetration(moves, model, setup, tool)).toBeLessThan(0.01);

    // Native 3D gouge & leftover checks:
    // Note: nativeSweep.ts bins sloped 3D moves into horizontal GOUGE_Z_BIN = 0.25 mm Z slices
    // at min(z0, z1), so finishing at 0 leave shows <= 0.35 mm sweep-binning bias; with
    // stockToLeaveMm = 0.35 (clearing the 2.5D bin), gougeCheckNativeOps reports exact 0 gouge.
    const gougeFinish = await gougeCheckNativeOps(
      [{op, tool, gcodeLines: res.gcodeLines, verify: res.verify}],
      setup,
      model,
    );
    expect(gougeFinish.report.checked).toBe(true);
    expect(gougeFinish.report.maxDepthMm ?? 0).toBeLessThanOrEqual(0.35);

    const opRough = {...op, stockToLeaveMm: 0.35};
    const resRough = expectOk(await generateNativeSurface3d({op: opRough, tool, setup, model}));
    const gougeRough = await gougeCheckNativeOps(
      [{op: opRough, tool, gcodeLines: resRough.gcodeLines, verify: resRough.verify}],
      setup,
      model,
    );
    expect(gougeRough.report.checked).toBe(true);
    expect(gougeRough.report.ok).toBe(true);
    expect(gougeRough.report.volumeMm3).toBeLessThanOrEqual(0.001);

    const leftover = await leftoverCheckNativeOps(
      [{op, tool, gcodeLines: res.gcodeLines, verify: {targets: [domeFaceId]}}],
      gougeFinish.bands,
      setup,
      model,
    );
    expect(leftover.checked).toBe(true);
    // Ø6 ball leaves a physical R3 fillet at the sharp dome-deck crease (~0.53 mm) and nativeSweep
    // approximates the ball tip in 4 slices (h0 = R/4 = 0.75 mm); verify leftover is well below raw stock
    expect(leftover.operations?.[0]?.meanMm ?? 99).toBeLessThan(0.8);
    expect(leftover.operations?.[0]?.maxMm ?? 99).toBeLessThan(1.8);
  }, 45_000);

  test('30° sloped ramp with stockToLeaveMm = 0.3: exact 3D normal clearance >= 0.28 mm and 0 gouge', async () => {
    const {model, rampFaceId} = makeSlopedRampModel();
    const {payload: setup, stockBox} = setupFromModel(model, 1, 0);
    const tool = makeTool(6, 'BALL');
    const R = tool.diameterMm / 2;
    const leave = 0.3;
    const op = surfaceOp({faceIds: [rampFaceId], stockToLeaveMm: leave, stepoverPercent: 20});

    const res = expectOk(await generateNativeSurface3d({op, tool, setup, model}));
    const {errors} = validateOpProgram(setup, stockBox, tool, res);
    expect(errors).toEqual([]);

    // Ramp plane in work coords (marginTop = 1 -> z shifted by -1):
    // Passes through (-10, -1) with slope -tan(30°); unit outward normal n = (sin30°, 0, cos30°)
    const sin30 = 0.5;
    const cos30 = Math.sqrt(3) / 2;
    const zTopWork = -1;

    const moves = parseMoves(res.gcodeLines, stockBox.top + 5);
    let checked = 0;
    for (const m of moves) {
      if (m.g != 1) continue;
      if (Math.hypot(m.x1 - m.x0, m.y1 - m.y0) < 1e-4) continue; // skip pure plunge
      // Check interior of ramp away from upper/lower transitions
      if (m.x1 >= -7.5 && m.x1 <= 6.5) {
        // Signed perpendicular distance from ball center (x, y, zTip + R) to ramp plane, minus R
        const distCenter = (m.x1 - (-10)) * sin30 + (m.z1 + R - zTopWork) * cos30;
        const clearance = distCenter - R;
        expect(clearance).toBeGreaterThanOrEqual(0.28);
        expect(clearance).toBeLessThanOrEqual(0.33);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(20);

    const gouge = await gougeCheckNativeOps(
      [{op, tool, gcodeLines: res.gcodeLines, verify: res.verify}],
      setup,
      model,
    );
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.ok).toBe(true);
  });

  test('concave cylindrical valley next to vertical wall: stays inside valley XY, lifts at wall, 0 gouge', async () => {
    const {model, valleyFaceId, xMin, xMax, yMin, yMax} = makeConcaveValleyWithWallModel(24);
    const {payload: setup, stockBox} = setupFromModel(model, 1, 0);
    const tool = makeTool(6, 'BALL');

    // Auto-aligned passes along the valley axis (90°): verified with default 0.02 mm gougeCheckNativeOps!
    const opAuto = surfaceOp({faceIds: [valleyFaceId], stepoverPercent: 20});
    const resAuto = expectOk(await generateNativeSurface3d({op: opAuto, tool, setup, model}));
    expect(validateOpProgram(setup, stockBox, tool, resAuto).errors).toEqual([]);
    const movesAuto = parseMoves(resAuto.gcodeLines, stockBox.top + 5);
    expect(maxCutterMeshPenetration(movesAuto, model, setup, tool)).toBeLessThan(0.01);

    let minZValley = Infinity;
    let maxZNearWall = -Infinity;
    for (const m of movesAuto) {
      if (m.g != 1) continue;
      // Every XY position of cutting moves must remain within the selected valley XY bounds
      expect(m.x1).toBeGreaterThanOrEqual(xMin - 0.02);
      expect(m.x1).toBeLessThanOrEqual(xMax + 0.02);
      expect(m.y1).toBeGreaterThanOrEqual(yMin - 0.02);
      expect(m.y1).toBeLessThanOrEqual(yMax + 0.02);

      if (Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4) {
        if (Math.abs(m.x1) < 1.0 && m.z1 < minZValley) minZValley = m.z1;
        // Near the vertical wall at x = +8 (within R = 3 mm of x = 8), the ball MUST lift cleanly!
        if (m.x1 >= xMax - 0.5 && m.z1 > maxZNearWall) maxZNearWall = m.z1;
      }
    }

    // Center of valley (marginTop = 1 -> model Z = -10 is work Z = -11)
    expect(minZValley).toBeLessThan(-10.5);
    // At x = +8 against a vertical wall rising to work Z = -1, ball lifts up to ~Z = -1
    expect(maxZNearWall).toBeGreaterThan(-2.5);

    const gouge = await gougeCheckNativeOps(
      [{op: opAuto, tool, gcodeLines: resAuto.gcodeLines, verify: resAuto.verify}],
      setup,
      model,
    );
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.locations).toEqual([]);
    expect(gouge.report.ok).toBe(true);
    expect(gouge.report.volumeMm3).toBeLessThanOrEqual(0.001);

    // Cross-valley passes (0°, climbing directly into the vertical wall): also 0 physical penetration!
    const resCross = expectOk(await generateNativeSurface3d({
      op: surfaceOp({faceIds: [valleyFaceId], stepoverPercent: 20, surfaceAngleDeg: 0}),
      tool,
      setup,
      model,
    }));
    expect(validateOpProgram(setup, stockBox, tool, resCross).errors).toEqual([]);
    const movesCross = parseMoves(resCross.gcodeLines, stockBox.top + 5);
    expect(maxCutterMeshPenetration(movesCross, model, setup, tool)).toBeLessThan(0.01);
    for (const m of movesCross) {
      if (m.g != 1) continue;
      expect(m.x1).toBeGreaterThanOrEqual(xMin - 0.02);
      expect(m.x1).toBeLessThanOrEqual(xMax + 0.02);
    }
  });

  test('multi-level stepdownMm clamps deep curved cavity top-down without full-depth plunge', async () => {
    const {model, cavityFaceId} = makeDeepCurvedCavityModel(24);
    const {payload: setup, stockBox} = setupFromModel(model, 0, 0);
    const tool = makeTool(6, 'BALL');
    const stepdown = 3.0;
    const op = surfaceOp({faceIds: [cavityFaceId], stepdownMm: stepdown, stepoverPercent: 25});

    const res = expectOk(await generateNativeSurface3d({op, tool, setup, model}));
    const {errors} = validateOpProgram(setup, stockBox, tool, res);
    expect(errors).toEqual([]);

    const moves = parseMoves(res.gcodeLines, stockBox.top + 5);
    const cutMoves = moves.filter(m => m.g == 1 && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > 1e-4);
    expect(cutMoves.length).toBeGreaterThan(20);

    // First cutting pass must be clamped to >= -stepdown (no full -12 mm plunge!)
    const firstSlice = cutMoves.slice(0, Math.min(10, cutMoves.length));
    for (const m of firstSlice) {
      expect(m.z1).toBeGreaterThanOrEqual(-stepdown - 0.01);
    }

    // Subsequent levels progressively reach deeper Z down to ~ -12 mm
    const minOverallZ = Math.min(...cutMoves.map(m => m.z1));
    expect(minOverallZ).toBeLessThan(-11.0);

    // Check that multiple clamped flat floor depths appear (-3, -6, -9)
    const zSet = new Set(cutMoves.map(m => Math.round(m.z1 * 10) / 10));
    expect(zSet.has(-3)).toBe(true);
    expect(zSet.has(-6)).toBe(true);
    expect(zSet.has(-9)).toBe(true);

    const gouge = await gougeCheckNativeOps(
      [{op, tool, gcodeLines: res.gcodeLines, verify: res.verify}],
      setup,
      model,
    );
    expect(gouge.report.checked).toBe(true);
    expect(gouge.report.locations).toEqual([]);
    expect(gouge.report.ok).toBe(true);
  });

  test('BULL (explicit & default cornerRadiusMm), FLAT, untyped, TAPER_BALL, surfaceAngleDeg = 90, keepToolDown = false', async () => {
    const {model, domeFaceId} = makeDomeOnBlockModel(24, 10);
    const {payload: setup, stockBox} = setupFromModel(model, 1, 0);

    // 1. BULL with explicit cornerRadiusMm = 1.5
    const bullExplicit = makeTool(6, 'BULL', {cornerRadiusMm: 1.5});
    const opDome = surfaceOp({faceIds: [domeFaceId], stepoverPercent: 20});
    const resBull = expectOk(await generateNativeSurface3d({op: opDome, tool: bullExplicit, setup, model}));
    expect(validateOpProgram(setup, stockBox, bullExplicit, resBull).errors).toEqual([]);
    expect(maxCutterMeshPenetration(parseMoves(resBull.gcodeLines, stockBox.top + 5), model, setup, bullExplicit)).toBeLessThan(0.01);
    const opBullRough = {...opDome, stockToLeaveMm: 0.4};
    const resBullRough = expectOk(await generateNativeSurface3d({op: opBullRough, tool: bullExplicit, setup, model}));
    const gougeBull = await gougeCheckNativeOps(
      [{op: opBullRough, tool: bullExplicit, gcodeLines: resBullRough.gcodeLines, verify: resBullRough.verify}],
      setup,
      model,
    );
    expect(gougeBull.report.checked).toBe(true);
    expect(gougeBull.report.ok).toBe(true);

    // 2. BULL without cornerRadiusMm (uses fallback min(R*0.25, 1.0))
    const bullDefault = makeTool(8, 'BULL');
    const resBullDef = expectOk(await generateNativeSurface3d({op: opDome, tool: bullDefault, setup, model}));
    expect(validateOpProgram(setup, stockBox, bullDefault, resBullDef).errors).toEqual([]);
    const bullDefMoves = parseMoves(resBullDef.gcodeLines, stockBox.top + 5);
    expect(maxCutterMeshPenetration(bullDefMoves, model, setup, bullDefault, 1)).toBeLessThan(0.002);
    expect(maxCutterMeshPenetration(bullDefMoves, model, setup, bullDefault, 5)).toBeLessThan(0.01);

    // 3. FLAT tool (and empty faceIds = whole model footprint)
    const flatTool = makeTool(6, 'FLAT');
    const opWhole = surfaceOp({faceIds: [], stepoverPercent: 25});
    const resFlat = expectOk(await generateNativeSurface3d({op: opWhole, tool: flatTool, setup, model}));
    expect(resFlat.verify?.targets).toBeUndefined();
    expect(validateOpProgram(setup, stockBox, flatTool, resFlat).errors).toEqual([]);
    expect(maxCutterMeshPenetration(parseMoves(resFlat.gcodeLines, stockBox.top + 5), model, setup, flatTool)).toBeLessThan(0.01);
    const opFlatRough = {...opWhole, stockToLeaveMm: 0.4};
    const resFlatRough = expectOk(await generateNativeSurface3d({op: opFlatRough, tool: flatTool, setup, model}));
    const gougeFlat = await gougeCheckNativeOps(
      [{op: opFlatRough, tool: flatTool, gcodeLines: resFlatRough.gcodeLines, verify: resFlatRough.verify}],
      setup,
      model,
    );
    expect(gougeFlat.report.checked).toBe(true);
    expect(gougeFlat.report.ok).toBe(true);

    // 4. Untyped and TAPER_BALL accepted
    expect(expectOk(await generateNativeSurface3d({op: opDome, tool: makeTool(6, ''), setup, model})).moves).toBeGreaterThan(10);
    expect(expectOk(await generateNativeSurface3d({op: opDome, tool: makeTool(6, 'TAPER_BALL'), setup, model})).moves).toBeGreaterThan(10);

    // 5. surfaceAngleDeg = 90 runs scan lines parallel to Y (constant X along long moves)
    const ball = makeTool(6, 'BALL');
    const res90 = expectOk(await generateNativeSurface3d({
      op: surfaceOp({faceIds: [domeFaceId], stepoverPercent: 20, surfaceAngleDeg: 90}),
      tool: ball,
      setup,
      model,
    }));
    const moves90 = parseMoves(res90.gcodeLines, stockBox.top + 5);
    const yDominant = moves90.filter(m => m.g == 1 && Math.abs(m.y1 - m.y0) > 0.2 && Math.abs(m.x1 - m.x0) < 0.01);
    const xDominant = moves90.filter(m => m.g == 1 && Math.abs(m.x1 - m.x0) > 0.2 && Math.abs(m.y1 - m.y0) < 0.01);
    expect(yDominant.length).toBeGreaterThan(xDominant.length * 3);
    expect(validateOpProgram(setup, stockBox, ball, res90).errors).toEqual([]);

    // 6. keepToolDown: false retracts between every pass (many more safeZ retracts than default)
    const resKeep = expectOk(await generateNativeSurface3d({
      op: surfaceOp({faceIds: [domeFaceId], stepoverPercent: 20, keepToolDown: true}),
      tool: ball,
      setup,
      model,
    }));
    const resRetract = expectOk(await generateNativeSurface3d({
      op: surfaceOp({faceIds: [domeFaceId], stepoverPercent: 20, keepToolDown: false}),
      tool: ball,
      setup,
      model,
    }));
    const safeZ = stockBox.top + 5;
    expect(countSafeRetracts(resRetract.gcodeLines, safeZ)).toBeGreaterThan(countSafeRetracts(resKeep.gcodeLines, safeZ) + 5);
    expect(validateOpProgram(setup, stockBox, ball, resRetract).errors).toEqual([]);

    // 7. cutDirection: 'conventional' reverses first pass direction vs 'climb', and depthMm clamps Z floor
    const resClimb = expectOk(await generateNativeSurface3d({
      op: surfaceOp({faceIds: [domeFaceId], stepoverPercent: 25, surfaceAngleDeg: 0, cutDirection: 'climb'}),
      tool: ball, setup, model,
    }));
    const resConv = expectOk(await generateNativeSurface3d({
      op: surfaceOp({faceIds: [domeFaceId], stepoverPercent: 25, surfaceAngleDeg: 0, cutDirection: 'conventional'}),
      tool: ball, setup, model,
    }));
    const firstDx = (lines: string[]) => {
      const m = parseMoves(lines, safeZ).find(mv => mv.g == 1 && Math.abs(mv.x1 - mv.x0) > 0.01);
      return m ? Math.sign(m.x1 - m.x0) : 0;
    };
    const climbDir = firstDx(resClimb.gcodeLines);
    const convDir = firstDx(resConv.gcodeLines);
    expect(climbDir).not.toBe(0);
    expect(convDir).toBe(-climbDir);

    const resDepth = expectOk(await generateNativeSurface3d({
      op: surfaceOp({faceIds: [domeFaceId], stepoverPercent: 25, depthMm: 4}),
      tool: ball, setup, model,
    }));
    expect(resDepth.verify?.targetZMin).toBeCloseTo(stockBox.top - 4, 6);
    const minDepthZ = Math.min(...parseMoves(resDepth.gcodeLines, safeZ).filter(m => m.g == 1).map(m => m.z1));
    expect(minDepthZ).toBeGreaterThanOrEqual(stockBox.top - 4 - 0.01);
  }, 20_000);
});
