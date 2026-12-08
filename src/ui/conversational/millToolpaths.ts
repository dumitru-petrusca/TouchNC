import {StockBox} from '../../toolpath/stockBox';
import {Values} from './op';
import type {MillGenerateOptions, MillProgramResult} from './millOps';
import {Emitter, lanePositions, zLevels} from './millEmitter';

/**
 * The toolpath generators of the conversational milling operations (see millOps.ts).
 * Each one takes the operation's values with the defaults filled in (lengths in mm, feeds in mm/min).
 */

function validateCommon(v: Values): string[] {
  const errors: string[] = [];
  if (!(v.toolDia > 0)) errors.push('Tool diameter must be > 0');
  if (!(v.depth > 0)) errors.push('Depth must be > 0');
  if (!(v.stepdown > 0)) errors.push('Stepdown must be > 0');
  if (!(v.stepover >= 5 && v.stepover <= 95)) errors.push('Stepover must be 5%–95%');
  if (!(v.feed > 0) || !(v.plunge > 0)) errors.push('Feed and plunge rates must be > 0');
  if (!(v.rpm > 0)) errors.push('Spindle RPM must be > 0');
  if (!(v.safeZ > Math.max(0, v.zTop))) errors.push('Safe Z must be above Top Z and 0');
  if (v.finish < 0) errors.push('Finish allowance cannot be negative');
  return errors;
}

function emptyResult(errors: string[], stock?: StockBox): MillProgramResult {
  return {
    gcode: '',
    stock: stock ?? {x0: -25, y0: -25, x1: 25, y1: 25, top: 0, bottom: -10},
    passes: 0,
    errors,
  };
}

// ------------------------------------------------------------------ 1. Facing

export function generateFace(v: Values, opts: MillGenerateOptions): MillProgramResult {
  const errors = validateCommon(v);
  if (!(v.width > 0) || !(v.length > 0)) {
    errors.push('Width and Length must be > 0');
  }
  if (v.finish >= v.depth) {
    errors.push('Finish Z must be less than Depth');
  }
  const centerOrigin = Math.round(v.origin) == 1;
  const x0 = centerOrigin ? v.x - v.width / 2 : v.x;
  const y0 = centerOrigin ? v.y - v.length / 2 : v.y;
  const x1 = x0 + v.width;
  const y1 = y0 + v.length;
  const stockH = Math.max(v.depth + 6, v.depth * 2, 10);
  const stock: StockBox = {x0, y0, x1, y1, top: Math.max(0, v.zTop), bottom: v.zTop - stockH};
  if (errors.length > 0) {
    return emptyResult(errors, stock);
  }

  const toolR = v.toolDia / 2;
  const maxStep = Math.max(0.1, v.toolDia * (v.stepover / 100));
  const lead = toolR + Math.max(1.5, 0.2 * v.toolDia);
  const edgeOverhang = Math.min(2, 0.1 * v.toolDia);
  const alongY = Math.round(v.dir) == 1;
  const oneWay = Math.round(v.pattern) == 1;
  const levels = zLevels(v.zTop, v.depth, v.stepdown, v.finish);
  const hopZ = Math.max(v.safeZ, v.zTop + 2);

  // Lane coordinates along the transverse axis.
  // For CW spindle (M3) climb facing: moving +X steps -Y (yMax -> yMin); moving +Y steps +X (xMin -> xMax).
  let lanes: number[];
  if (!alongY) {
    const low = y0 + toolR - edgeOverhang;
    const high = y1 - toolR + edgeOverhang;
    lanes = low >= high ? [(y0 + y1) / 2] : lanePositions(high, low, maxStep);
  } else {
    const low = x0 + toolR - edgeOverhang;
    const high = x1 - toolR + edgeOverhang;
    lanes = low >= high ? [(x0 + x1) / 2] : lanePositions(low, high, maxStep);
  }

  const cutA = alongY ? y0 - lead : x0 - lead;
  const cutB = alongY ? y1 + lead : x1 + lead;
  const em = new Emitter(opts.inches);
  em.header('Facing', opts.toolNumber ?? 1, v.toolDia, stock, v.rpm, v.safeZ);

  for (let zi = 0; zi < levels.length; zi++) {
    const z = levels[zi];
    em.raw(`(Pass ${zi + 1}/${levels.length}: Z=${em.fmt(z)})`);
    let forward = true;
    for (let li = 0; li < lanes.length; li++) {
      const lane = lanes[li];
      const startAlong = oneWay || forward ? cutA : cutB;
      const endAlong = oneWay || forward ? cutB : cutA;
      const sx = alongY ? lane : startAlong;
      const sy = alongY ? startAlong : lane;
      const ex = alongY ? lane : endAlong;
      const ey = alongY ? endAlong : lane;

      if (li == 0) {
        em.rapidZ(hopZ);
        em.rapidXY(sx, sy);
        em.feedZ(z, v.plunge);
      } else if (oneWay) {
        em.rapidZ(hopZ);
        em.rapidXY(sx, sy);
        em.feedZ(z, v.plunge);
      } else {
        // Already outside stock in open air: link smoothly to next lane
        em.feedXY(sx, sy, v.feed);
      }
      em.feedXY(ex, ey, v.feed);
      if (!oneWay) {
        forward = !forward;
      }
    }
  }

  em.footer(v.safeZ);
  return {gcode: em.lines.join('\n') + '\n', stock, passes: levels.length, errors: []};
}

// ------------------------------------------------------------------ 2. Circular Pocket

export function generateCircPocket(v: Values, opts: MillGenerateOptions): MillProgramResult {
  const errors = validateCommon(v);
  if (!(v.dia > v.toolDia + 1e-3)) {
    errors.push('Pocket diameter must be larger than Tool Ø');
  }
  const margin = Math.max(10, 0.25 * Math.max(v.dia, 10));
  const halfStock = Math.max(v.dia, 10) / 2 + margin;
  const stockH = Math.max(v.depth + 6, v.depth * 1.6, 10);
  const stock: StockBox = {
    x0: v.cx - halfStock, y0: v.cy - halfStock,
    x1: v.cx + halfStock, y1: v.cy + halfStock,
    top: Math.max(0, v.zTop), bottom: v.zTop - stockH,
  };
  if (errors.length > 0) {
    return emptyResult(errors, stock);
  }

  const toolR = v.toolDia / 2;
  const rFinal = v.dia / 2 - toolR;
  const effFinish = v.finish > 1e-4 ? Math.min(v.finish, rFinal * 0.45) : 0;
  const rRough = Math.max(0, rFinal - effFinish);
  const maxStep = Math.max(0.1, v.toolDia * (v.stepover / 100));
  const ccw = Math.round(v.cutDir) == 0; // internal climb = CCW (G3)
  const useHelix = Math.round(v.entry) == 0 && rRough >= 0.08 * v.toolDia;
  const levels = zLevels(v.zTop, v.depth, v.stepdown);

  const em = new Emitter(opts.inches);
  const cx = em.q(v.cx), cy = em.q(v.cy);
  em.header('Circular Pocket', opts.toolNumber ?? 1, v.toolDia, stock, v.rpm, v.safeZ);

  const rHelix = useHelix ? Math.min(rRough, Math.max(0.15 * v.toolDia, Math.min(rRough, 0.4 * v.toolDia))) : 0;
  const approachZ = v.zTop + 1;

  for (let zi = 0; zi < levels.length; zi++) {
    const z = levels[zi];
    const zStart = zi == 0 ? approachZ : levels[zi - 1] + 0.5;
    em.raw(`(Pass ${zi + 1}/${levels.length}: Z=${em.fmt(z)})`);

    let curR = 0;
    if (useHelix) {
      const qr = em.q(rHelix);
      if (zi == 0) {
        em.rapidXY(cx + qr, cy);
        em.feedZ(approachZ, v.plunge);
      } else {
        // Retract slightly off previous floor/wall before repositioning to helix start
        em.feedZ(zStart, v.feed);
        em.feedXY(cx + qr, cy, v.feed);
      }
      em.helixTo(ccw, cx, cy, qr, zStart, z, v.rampAngle, v.plunge);
      curR = qr;
    } else {
      if (zi == 0) {
        em.rapidXY(cx, cy);
        em.feedZ(approachZ, v.plunge);
      } else {
        em.feedZ(zStart, v.feed);
        em.feedXY(cx, cy, v.feed);
      }
      em.feedZ(z, v.plunge);
      curR = 0;
    }

    // Concentric outward roughing rings
    const rings: number[] = [];
    if (rRough > curR + 1e-4) {
      const count = Math.max(1, Math.ceil((rRough - curR) / maxStep));
      for (let i = 1; i <= count; i++) {
        rings.push(curR + (rRough - curR) * (i / count));
      }
    }
    for (const r of rings) {
      const qr = em.q(r);
      em.feedXY(cx + qr, cy, v.feed);
      em.fullCircle(ccw, cx, cy, qr, undefined, undefined, v.feed);
    }

    // Wall finish pass
    if (effFinish > 1e-4) {
      const qr = em.q(rFinal);
      em.feedXY(cx + qr, cy, v.feed);
      em.fullCircle(ccw, cx, cy, qr, undefined, undefined, v.feed);
      // Spring off wall slightly before lifting
      const pull = Math.max(0, qr - Math.min(1, toolR * 0.25));
      em.feedXY(cx + pull, cy, v.feed);
    }
  }

  em.footer(v.safeZ);
  return {gcode: em.lines.join('\n') + '\n', stock, passes: levels.length, errors: []};
}

// ------------------------------------------------------------------ 3. Rectangular Pocket

/** Emits a closed rounded (or sharp) rectangle loop centered at (cx, cy) with half-extents (hx, hy). */
function emitRectLoop(em: Emitter, cx: number, cy: number, hx: number, hy: number, cornerPathR: number, ccw: boolean, feed: number) {
  const qcx = em.q(cx), qcy = em.q(cy);
  const qhx = em.q(Math.max(0, hx)), qhy = em.q(Math.max(0, hy));
  const qr = em.q(Math.max(0, Math.min(cornerPathR, qhx, qhy)));

  // Start at bottom-edge midpoint (qcx, qcy - qhy)
  em.feedXY(qcx, qcy - qhy, feed);

  if (qr <= 1e-4) {
    // Sharp toolpath corners (naturally leaves toolR fillet in pocket corners)
    if (ccw) {
      em.feedXY(qcx + qhx, qcy - qhy);
      em.feedXY(qcx + qhx, qcy + qhy);
      em.feedXY(qcx - qhx, qcy + qhy);
      em.feedXY(qcx - qhx, qcy - qhy);
      em.feedXY(qcx, qcy - qhy);
    } else {
      em.feedXY(qcx - qhx, qcy - qhy);
      em.feedXY(qcx - qhx, qcy + qhy);
      em.feedXY(qcx + qhx, qcy + qhy);
      em.feedXY(qcx + qhx, qcy - qhy);
      em.feedXY(qcx, qcy - qhy);
    }
    return;
  }

  // Rounded toolpath corners: exact orthogonal 90° arcs around each corner center
  const ix = qhx - qr;
  const iy = qhy - qr;
  if (ccw) {
    em.feedXY(qcx + ix, qcy - qhy);
    em.arc(true, qcx + qhx, qcy - iy, qcx + ix, qcy - iy);
    em.feedXY(qcx + qhx, qcy + iy);
    em.arc(true, qcx + ix, qcy + qhy, qcx + ix, qcy + iy);
    em.feedXY(qcx - ix, qcy + qhy);
    em.arc(true, qcx - qhx, qcy + iy, qcx - ix, qcy + iy);
    em.feedXY(qcx - qhx, qcy - iy);
    em.arc(true, qcx - ix, qcy - qhy, qcx - ix, qcy - iy);
    em.feedXY(qcx, qcy - qhy);
  } else {
    em.feedXY(qcx - ix, qcy - qhy);
    em.arc(false, qcx - qhx, qcy - iy, qcx - ix, qcy - iy);
    em.feedXY(qcx - qhx, qcy + iy);
    em.arc(false, qcx - ix, qcy + qhy, qcx - ix, qcy + iy);
    em.feedXY(qcx + ix, qcy + qhy);
    em.arc(false, qcx + qhx, qcy + iy, qcx + ix, qcy + iy);
    em.feedXY(qcx + qhx, qcy - iy);
    em.arc(false, qcx + ix, qcy - qhy, qcx + ix, qcy - iy);
    em.feedXY(qcx, qcy - qhy);
  }
}

export function generateRectPocket(v: Values, opts: MillGenerateOptions): MillProgramResult {
  const errors = validateCommon(v);
  if (!(v.width > v.toolDia + 1e-3) || !(v.length > v.toolDia + 1e-3)) {
    errors.push('Width and Length must be larger than Tool Ø');
  }
  if (v.cornerR < 0) {
    errors.push('Corner radius cannot be negative');
  } else if (v.cornerR > Math.min(v.width, v.length) / 2 + 1e-6) {
    errors.push('Corner radius exceeds half of Width or Length');
  }
  const cornerOrigin = Math.round(v.origin) == 1;
  const cxRaw = cornerOrigin ? v.x + v.width / 2 : v.x;
  const cyRaw = cornerOrigin ? v.y + v.length / 2 : v.y;
  const margin = Math.max(10, 0.2 * Math.max(v.width, v.length, 10));
  const stockH = Math.max(v.depth + 6, v.depth * 1.6, 10);
  const stock: StockBox = {
    x0: cxRaw - v.width / 2 - margin, y0: cyRaw - v.length / 2 - margin,
    x1: cxRaw + v.width / 2 + margin, y1: cyRaw + v.length / 2 + margin,
    top: Math.max(0, v.zTop), bottom: v.zTop - stockH,
  };
  if (errors.length > 0) {
    return emptyResult(errors, stock);
  }

  const toolR = v.toolDia / 2;
  const hxFin = v.width / 2 - toolR;
  const hyFin = v.length / 2 - toolR;
  const minHalf = Math.min(hxFin, hyFin);
  const effFinish = v.finish > 1e-4 ? Math.min(v.finish, minHalf * 0.45) : 0;
  const hxRough = Math.max(0, hxFin - effFinish);
  const hyRough = Math.max(0, hyFin - effFinish);
  // Clamp internal radial stepover to <= 0.68 * D so 90° diagonal corners never leave uncut islands (1/sqrt(2) = 0.707).
  const maxStep = Math.max(0.1, Math.min(v.stepover / 100, 0.68) * v.toolDia);
  const ccw = Math.round(v.cutDir) == 0;
  const entryMode = Math.round(v.entry); // 0=Ramp, 1=Helix, 2=Plunge
  const levels = zLevels(v.zTop, v.depth, v.stepdown);
  const cornerPathRFin = Math.max(0, v.cornerR - toolR);

  // Build outward concentric roughing offsets by marching inward from (hxRough, hyRough) then reversing.
  const roughLoops: [number, number][] = [];
  const steps = Math.max(1, Math.ceil(Math.min(hxRough, hyRough) / maxStep));
  for (let i = 1; i <= steps; i++) {
    const shrink = Math.min(hxRough, hyRough) * (1 - i / steps);
    roughLoops.push([Math.max(0, hxRough - shrink), Math.max(0, hyRough - shrink)]);
  }

  const em = new Emitter(opts.inches);
  const cx = em.q(cxRaw), cy = em.q(cyRaw);
  em.header('Rectangular Pocket', opts.toolNumber ?? 1, v.toolDia, stock, v.rpm, v.safeZ);

  const approachZ = v.zTop + 1;
  const [innerHx, innerHy] = roughLoops[0];
  const canHelix = entryMode == 1 && Math.min(hxRough, hyRough) >= 0.12 * v.toolDia;
  const rHelix = canHelix ? Math.min(hxRough, hyRough, Math.max(0.15 * v.toolDia, 0.4 * v.toolDia)) : 0;
  const useRamp = entryMode == 0 || (entryMode == 1 && !canHelix);

  // Ramp endpoints along the longer inner center line (or a short safe segment within the rough pocket)
  const rampX = hxRough >= hyRough ? Math.max(innerHx, Math.min(hxRough, v.toolDia * 0.75)) : 0;
  const rampY = hxRough < hyRough ? Math.max(innerHy, Math.min(hyRough, v.toolDia * 0.75)) : 0;

  for (let zi = 0; zi < levels.length; zi++) {
    const z = levels[zi];
    const zStart = zi == 0 ? approachZ : levels[zi - 1] + 0.5;
    em.raw(`(Pass ${zi + 1}/${levels.length}: Z=${em.fmt(z)})`);

    if (canHelix) {
      const qr = em.q(rHelix);
      if (zi == 0) {
        em.rapidXY(cx + qr, cy);
        em.feedZ(approachZ, v.plunge);
      } else {
        em.feedZ(zStart, v.feed);
        em.feedXY(cx + qr, cy, v.feed);
      }
      em.helixTo(ccw, cx, cy, qr, zStart, z, v.rampAngle, v.plunge);
    } else if (useRamp && (rampX > 1e-3 || rampY > 1e-3)) {
      const p0: [number, number] = [cx - rampX, cy - rampY];
      const p1: [number, number] = [cx + rampX, cy + rampY];
      if (zi == 0) {
        em.rapidXY(p0[0], p0[1]);
        em.feedZ(approachZ, v.plunge);
      } else {
        em.feedZ(zStart, v.feed);
        em.feedXY(p0[0], p0[1], v.feed);
      }
      em.linearRamp(p0, p1, zStart, z, v.rampAngle, v.plunge);
    } else {
      if (zi == 0) {
        em.rapidXY(cx, cy);
        em.feedZ(approachZ, v.plunge);
      } else {
        em.feedZ(zStart, v.feed);
        em.feedXY(cx, cy, v.feed);
      }
      em.feedZ(z, v.plunge);
    }

    // Concentric roughing loops outward
    for (const [lhx, lhy] of roughLoops) {
      const shrinkFromFin = Math.max(hxFin - lhx, hyFin - lhy);
      const rLoop = Math.max(0, cornerPathRFin - shrinkFromFin);
      emitRectLoop(em, cx, cy, lhx, lhy, rLoop, ccw, v.feed);
    }

    // Wall finish pass
    if (effFinish > 1e-4) {
      emitRectLoop(em, cx, cy, hxFin, hyFin, cornerPathRFin, ccw, v.feed);
      // Pull off bottom wall toward center before lifting
      const pull = Math.min(1, hyFin * 0.25, toolR * 0.25);
      em.feedXY(cx, cy - hyFin + pull, v.feed);
    }
  }

  em.footer(v.safeZ);
  return {gcode: em.lines.join('\n') + '\n', stock, passes: levels.length, errors: []};
}

// ------------------------------------------------------------------ 4. Slot

export function generateSlot(v: Values, opts: MillGenerateOptions): MillProgramResult {
  const errors = validateCommon(v);
  if (v.width < v.toolDia - 1e-4) {
    errors.push('Slot width must be at least Tool Ø');
  }
  if (v.length < v.width - 1e-4) {
    errors.push('Slot length must be at least Slot width');
  }

  const rad = v.angle * Math.PI / 180;
  const ux = Math.cos(rad), uy = Math.sin(rad);
  const nx = -uy, ny = ux;
  const halfLen = Math.max(0, (v.length - v.width) / 2);
  const startOrigin = Math.round(v.origin) == 1;
  // When Origin == Start, (x, y) is the center of the starting semicircle (so slot runs halfLen*2 along Angle)
  const cxRaw = startOrigin ? v.x + ux * halfLen : v.x;
  const cyRaw = startOrigin ? v.y + uy * halfLen : v.y;

  const end0x = cxRaw - ux * halfLen, end0y = cyRaw - uy * halfLen;
  const end1x = cxRaw + ux * halfLen, end1y = cyRaw + uy * halfLen;
  const slotR = v.width / 2;
  const minX = Math.min(end0x, end1x) - slotR;
  const maxX = Math.max(end0x, end1x) + slotR;
  const minY = Math.min(end0y, end1y) - slotR;
  const maxY = Math.max(end0y, end1y) + slotR;
  const margin = Math.max(10, 0.2 * Math.max(v.length, v.width, 10));
  const stockH = Math.max(v.depth + 6, v.depth * 1.6, 10);
  const stock: StockBox = {
    x0: minX - margin, y0: minY - margin,
    x1: maxX + margin, y1: maxY + margin,
    top: Math.max(0, v.zTop), bottom: v.zTop - stockH,
  };
  if (errors.length > 0) {
    return emptyResult(errors, stock);
  }

  const toolR = v.toolDia / 2;
  const rwFin = Math.max(0, (v.width - v.toolDia) / 2);
  const isWide = rwFin > 1e-3;
  const effFinish = isWide && v.finish > 1e-4 ? Math.min(v.finish, rwFin * 0.45) : 0;
  const rwRough = Math.max(0, rwFin - effFinish);
  const maxStep = Math.max(0.1, v.toolDia * (v.stepover / 100));
  const ccw = Math.round(v.cutDir) == 0;
  const useRamp = Math.round(v.entry) == 0 && halfLen > 1e-3;
  const levels = zLevels(v.zTop, v.depth, v.stepdown);

  const em = new Emitter(opts.inches);
  const c0x = em.q(end0x), c0y = em.q(end0y);
  const c1x = em.q(end1x), c1y = em.q(end1y);
  const approachZ = v.zTop + 1;
  em.header('Slot', opts.toolNumber ?? 1, v.toolDia, stock, v.rpm, v.safeZ);

  /** Emits one closed stadium/obround loop at radial offset `r` around segment c0->c1. */
  const emitObround = (r: number) => {
    // Quantize normal offset (dx, dy) so start and end of each 180° cap are exact reflections around c0 / c1 -> zero arc error.
    const dx = em.q(nx * r), dy = em.q(ny * r);
    if (Math.hypot(dx, dy) <= 1e-4) {
      return;
    }
    if (ccw) {
      em.feedXY(c0x - dx, c0y - dy, v.feed);
      if (halfLen > 1e-4) {
        em.feedXY(c1x - dx, c1y - dy);
      }
      em.arc(true, c1x + dx, c1y + dy, c1x, c1y);
      if (halfLen > 1e-4) {
        em.feedXY(c0x + dx, c0y + dy);
      }
      em.arc(true, c0x - dx, c0y - dy, c0x, c0y);
    } else {
      em.feedXY(c0x + dx, c0y + dy, v.feed);
      if (halfLen > 1e-4) {
        em.feedXY(c1x + dx, c1y + dy);
      }
      em.arc(false, c1x - dx, c1y - dy, c1x, c1y);
      if (halfLen > 1e-4) {
        em.feedXY(c0x - dx, c0y - dy);
      }
      em.arc(false, c0x + dx, c0y + dy, c0x, c0y);
    }
  };

  for (let zi = 0; zi < levels.length; zi++) {
    const z = levels[zi];
    const zStart = zi == 0 ? approachZ : levels[zi - 1] + 0.5;
    em.raw(`(Pass ${zi + 1}/${levels.length}: Z=${em.fmt(z)})`);

    // Centerline entry (ramp along centerline, or plunge at c0 and sweep to c1)
    if (zi == 0) {
      em.rapidXY(c0x, c0y);
      em.feedZ(approachZ, v.plunge);
    } else if (isWide || useRamp) {
      em.feedZ(zStart, v.feed);
      em.feedXY(c0x, c0y, v.feed);
    }

    if (useRamp) {
      em.linearRamp([c0x, c0y], [c1x, c1y], zStart, z, v.rampAngle, v.plunge);
      // Ensure full centerline is clean at z
      em.feedXY(c1x, c1y, v.feed);
      em.feedXY(c0x, c0y, v.feed);
    } else {
      em.feedZ(z, v.plunge);
      if (halfLen > 1e-4) {
        em.feedXY(c1x, c1y, v.feed);
        if (isWide) {
          em.feedXY(c0x, c0y, v.feed);
        }
      }
    }

    if (isWide) {
      if (rwRough > 1e-4) {
        const count = Math.max(1, Math.ceil(rwRough / maxStep));
        for (let i = 1; i <= count; i++) {
          emitObround(rwRough * (i / count));
        }
      }
      if (effFinish > 1e-4) {
        emitObround(rwFin);
        // Pull off wall back to centerline before lifting
        em.feedXY(c0x, c0y, v.feed);
      }
    } else if (halfLen > 1e-4 && !useRamp && zi < levels.length - 1) {
      // Exact-width plunge slot: return to c0 on next pass automatically or stay at c1; bring back at current Z
      em.feedXY(c0x, c0y, v.feed);
    }
  }

  em.footer(v.safeZ);
  return {gcode: em.lines.join('\n') + '\n', stock, passes: levels.length, errors: []};
}
