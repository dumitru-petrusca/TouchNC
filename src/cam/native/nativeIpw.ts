import type {CrossSection, ManifoldToplevel, SimplePolygon} from 'manifold-3d';
import type {CamGenerateSetupPayload, CamGenerateToolPayload} from '../camGenerator';
import {Poly2, unionCrossSections} from './nativeCamCommon';
import {
  clusterLevels, discPoly, GOUGE_Z_BIN, mergeCollinear, normalizeSweepTool, parseSweepCommands,
  piecePolys, SweepCommand, SweepPiece, SweepTool, unionSweepPolys, VerticalCorridor,
} from './nativeSweep';

/**
 * In-Process Workpiece (IPW) 2D Z-slice stock tracker for same-setup rest machining ([R159]).
 *
 * Records each operation's cutting moves (`G1`/`G2`/`G3`/`G81`–`G83`, ignoring `G0` rapids and
 * moves above `stockTop`) as cumulative 2D cleared `CrossSection` layers in work XY coordinates:
 * - Cylindrical flat-bottomed cutters (`FLAT`, `FACE`, `REAMER`, etc.): full radius `R` cleared for
 *   all `zQuery >= z - 0.01`.
 * - Shaped tips (`BALL`, `BULL`, `DRILL`, `SPOT_DRILL`, `CHAMFER`, `V`, etc.): exact effective
 *   radius `r(zQuery - z)` inside the tip zone `[z, z + tipHeight]` and full radius `R` above it.
 * - `WOODRUFF` / T-slot cutters: cleared ONLY within `[z, z + fluteLengthMm]` (never above the
 *   cutter disc body).
 */

const IPW_Z_TOL = 0.02;
const IPW_MIN_AREA = 1e-3;
const IPW_SIMPLIFY_TOL = 0.005;
const POINTED_TYPES: ReadonlySet<string> = new Set(['DRILL', 'CENTER', 'CHAMFER', 'V', 'SPOT_DRILL', 'COUNTER']);

interface IpwLayer {
  id: number
  zLo: number
  zHi: number
  region: CrossSection
}

interface IpwTipEntry {
  id: number
  z: number
  tipTop: number
  tool: SweepTool
  pieces: SweepPiece[]
  cache: Map<number, CrossSection | null>
}

/** Tip-shaping height above the cutter tip before the full cylindrical radius `R` begins (mm). */
export function ipwToolTipHeight(tool: SweepTool): number {
  const r = tool.diameterMm / 2;
  if (!(r > 0)) return 0;
  if (tool.type == 'WOODRUFF') return 0;
  if (tool.type == 'BALL') return r;
  if (tool.type == 'BULL' && tool.cornerRadiusMm && tool.cornerRadiusMm > 0) {
    return Math.min(tool.cornerRadiusMm, r);
  }
  if (POINTED_TYPES.has(tool.type) && tool.tipAngleDeg && tool.tipAngleDeg > 0 && tool.tipAngleDeg < 180) {
    const tanH = Math.tan(((tool.tipAngleDeg / 2) * Math.PI) / 180);
    return r / Math.max(tanH, 1e-6);
  }
  return 0;
}

/**
 * Effective cutting radius (mm) of `tool` at height `h = zQuery - zCut` above the tool tip.
 * Returns `0` below the tip (`h < -0.01`) or above a `WOODRUFF` cutter disc (`h > fluteLengthMm + 0.01`).
 */
export function effectiveRadiusAtHeight(tool: SweepTool, h: number): number {
  const r = tool.diameterMm / 2;
  if (!(r > 0) || h < -0.01) return 0;
  const hc = Math.max(0, h);
  if (tool.type == 'WOODRUFF') {
    const fl = tool.fluteLengthMm && tool.fluteLengthMm > 0 ? tool.fluteLengthMm : 1.0;
    return hc <= fl + 0.01 ? r : 0;
  }
  if (tool.type == 'BALL') {
    if (hc >= r) return r;
    return Math.sqrt(Math.max(0, r * r - (r - hc) * (r - hc)));
  }
  if (tool.type == 'BULL' && tool.cornerRadiusMm && tool.cornerRadiusMm > 0) {
    const c = Math.min(tool.cornerRadiusMm, r);
    if (hc >= c) return r;
    return (r - c) + Math.sqrt(Math.max(0, c * c - (c - hc) * (c - hc)));
  }
  if (POINTED_TYPES.has(tool.type) && tool.tipAngleDeg && tool.tipAngleDeg > 0 && tool.tipAngleDeg < 180) {
    const tanH = Math.tan(((tool.tipAngleDeg / 2) * Math.PI) / 180);
    const coneH = r / Math.max(tanH, 1e-6);
    return hc >= coneH ? r : hc * tanH;
  }
  return r;
}

/**
 * Extracts cutting pieces and Woodruff vertical corridors from parsed G-code commands for IPW
 * tracking: ignores `G0` rapids and any cut wholly at/above `stockTop`, and conservatively uses
 * the upper Z of each ramped/helical sub-piece so uncut ramp wedges are never treated as air.
 */
export function ipwCutPieces(
  cmds: readonly SweepCommand[],
  stockTop: number,
  isWoodruff: boolean,
): { pieces: SweepPiece[], corridors: VerticalCorridor[] } {
  const pieces: SweepPiece[] = [];
  const corridors: VerticalCorridor[] = [];
  let pos: [number, number, number] | null = null;

  for (const c of cmds) {
    const p = c.p;
    if (c.g == 81 || c.g == 82 || c.g == 83) {
      const cur: [number, number, number] | null = pos;
      const x: number = p.X ?? (cur ? cur[0] : 0);
      const y: number = p.Y ?? (cur ? cur[1] : 0);
      const rz: number = p.R ?? (cur ? cur[2] : stockTop + 3.0);
      const zBot: number = p.Z ?? rz;
      if (zBot < stockTop - 1e-6) {
        if (isWoodruff) {
          corridors.push({x, y, zLo: Math.min(rz, zBot), zHi: Math.min(Math.max(rz, zBot), stockTop)});
        } else {
          pieces.push({kind: 'line', z: Math.min(rz, zBot), x0: x, y0: y, x1: x, y1: y, flat: true});
        }
      }
      pos = [x, y, rz];
      continue;
    }

    if (pos == null) {
      pos = [p.X ?? 0, p.Y ?? 0, p.Z ?? stockTop + 10];
      continue;
    }

    const nxt: [number, number, number] = [p.X ?? pos[0], p.Y ?? pos[1], p.Z ?? pos[2]];
    if (c.g == 0) {
      // Never record G0 rapid moves as removed stock
      pos = nxt;
      continue;
    }

    if (Math.min(pos[2], nxt[2]) >= stockTop - 1e-6) {
      pos = nxt;
      continue;
    }

    if ((c.g == 2 || c.g == 3) && (p.I != undefined || p.J != undefined)) {
      const cx = pos[0] + (p.I ?? 0);
      const cy = pos[1] + (p.J ?? 0);
      const ra = Math.hypot(pos[0] - cx, pos[1] - cy);
      const a0 = Math.atan2(pos[1] - cy, pos[0] - cx);
      const a1 = Math.atan2(nxt[1] - cy, nxt[0] - cx);
      const ccw = c.g == 3;
      let sweep = a1 - a0;
      if (ccw && sweep <= 1e-9) sweep += 2 * Math.PI;
      else if (!ccw && sweep >= -1e-9) sweep -= 2 * Math.PI;
      const dz = nxt[2] - pos[2];
      const flat = Math.abs(dz) < 1e-9;
      const n = Math.max(1, Math.ceil(Math.abs(dz) / GOUGE_Z_BIN), Math.ceil(Math.abs(sweep) / Math.PI));
      for (let i = 0; i < n; i++) {
        const za = pos[2] + (dz * i) / n;
        const zb = pos[2] + (dz * (i + 1)) / n;
        // Conservative Z for helical ramps: material is guaranteed clear at/above max(za, zb)
        const z = flat ? pos[2] : Math.max(za, zb);
        if (z >= stockTop - 1e-6) continue;
        pieces.push({kind: 'arc', z, cx, cy, ra, a0: a0 + (sweep * i) / n, sweep: sweep / n, flat});
      }
    } else {
      const dz = nxt[2] - pos[2];
      const sameXY = Math.abs(nxt[0] - pos[0]) < 1e-9 && Math.abs(nxt[1] - pos[1]) < 1e-9;
      if (sameXY) {
        if (dz < -1e-9) {
          // Downward plunge clears the vertical cylinder down to nxt[2]
          if (isWoodruff) {
            corridors.push({x: pos[0], y: pos[1], zLo: nxt[2], zHi: Math.min(pos[2], stockTop)});
          } else {
            pieces.push({kind: 'line', z: nxt[2], x0: pos[0], y0: pos[1], x1: pos[0], y1: pos[1], flat: true});
          }
        }
        pos = nxt;
        continue;
      }
      const flat = Math.abs(dz) < 1e-9;
      const n = Math.max(1, Math.ceil(Math.abs(dz) / GOUGE_Z_BIN));
      for (let i = 0; i < n; i++) {
        const fa = i / n;
        const fb = (i + 1) / n;
        const za = pos[2] + dz * fa;
        const zb = pos[2] + dz * fb;
        const z = flat ? pos[2] : Math.max(za, zb);
        if (z >= stockTop - 1e-6) continue;
        pieces.push({
          kind: 'line',
          z,
          x0: pos[0] + (nxt[0] - pos[0]) * fa,
          y0: pos[1] + (nxt[1] - pos[1]) * fa,
          x1: pos[0] + (nxt[0] - pos[0]) * fb,
          y1: pos[1] + (nxt[1] - pos[1]) * fb,
          flat,
        });
      }
    }
    pos = nxt;
  }

  return {pieces: mergeCollinear(pieces), corridors};
}

/**
 * Tracks cumulative in-process cleared stock across operations in one machining setup.
 * Always call `dispose()` when finished to release all WASM `CrossSection` objects.
 */
export class NativeIpw {
  private readonly layers: IpwLayer[] = [];
  private readonly tipEntries: IpwTipEntry[] = [];
  private nextId = 1;
  private disposed = false;

  constructor(
    private readonly wasm: ManifoldToplevel,
    private readonly defaultStockTop: number,
  ) {}

  /** True when no prior cleared material has been recorded yet. */
  isEmpty(): boolean {
    return this.layers.length == 0 && this.tipEntries.length == 0;
  }

  /** Number of stored precomputed Z-slice layers (for diagnostics/tests). */
  get layerCount(): number {
    return this.layers.length;
  }

  /**
   * Parses cutting moves from `gcodeLines` and records the tool's swept 2D footprint into the IPW
   * at its corresponding Z intervals.
   */
  recordOp(
    gcodeLines: readonly string[],
    tool: CamGenerateToolPayload,
    setup: CamGenerateSetupPayload,
  ): void {
    if (this.disposed) return;
    const st = normalizeSweepTool(tool);
    const R = st.diameterMm / 2;
    if (!(R > 0) || !isFinite(R)) return;

    const stockTop = Number.isFinite(setup?.workStockBounds?.max?.[2])
      ? setup.workStockBounds.max[2]
      : this.defaultStockTop;
    const isWoodruff = st.type == 'WOODRUFF';
    const cmds = parseSweepCommands(gcodeLines);
    const {pieces, corridors} = ipwCutPieces(cmds, stockTop, isWoodruff);

    const CS = this.wasm.CrossSection;

    if (isWoodruff) {
      const fl = st.fluteLengthMm && st.fluteLengthMm > 0 ? st.fluteLengthMm : 1.0;
      for (const c of corridors) {
        if (c.zLo >= stockTop - 1e-6) continue;
        const disc = new CS([discPoly(c.x, c.y, R)] as SimplePolygon[], 'Positive');
        if (!disc.isEmpty() && disc.area() > IPW_MIN_AREA) {
          this.layers.push({id: this.nextId++, zLo: c.zLo, zHi: c.zHi + fl, region: disc});
        } else {
          disc.delete();
        }
      }
      if (pieces.length == 0) return;
      for (const [z, lv] of clusterLevels(pieces)) {
        const polys: Poly2[] = [];
        for (const pc of lv) {
          for (const poly of piecePolys(pc, R)) polys.push(poly);
        }
        if (polys.length == 0) continue;
        const raw = unionSweepPolys(this.wasm, polys);
        const simp = raw.simplify(IPW_SIMPLIFY_TOL);
        raw.delete();
        if (!simp.isEmpty() && simp.area() > IPW_MIN_AREA) {
          // Woodruff removes material ONLY within [z, z + fluteLengthMm], never above the cutter body
          this.layers.push({id: this.nextId++, zLo: z, zHi: z + fl, region: simp});
        } else {
          simp.delete();
        }
      }
      return;
    }

    if (pieces.length == 0) return;
    const tipH = ipwToolTipHeight(st);
    const levels = clusterLevels(pieces); // ascending Z (deepest first)
    let seenCapUnion: CrossSection | null = null;

    try {
      for (const [z, lv] of levels) {
        const polys: Poly2[] = [];
        for (const pc of lv) {
          for (const poly of piecePolys(pc, R)) polys.push(poly);
        }
        if (polys.length > 0) {
          const raw = unionSweepPolys(this.wasm, polys);
          const simp = raw.simplify(IPW_SIMPLIFY_TOL);
          raw.delete();

          if (!simp.isEmpty() && simp.area() > IPW_MIN_AREA) {
            const zCapLo = z + tipH;
            if (seenCapUnion) {
              const fresh = simp.subtract(seenCapUnion);
              simp.delete();
              if (!fresh.isEmpty() && fresh.area() > IPW_MIN_AREA) {
                const nextSeen: CrossSection = CS.union(seenCapUnion, fresh);
                seenCapUnion.delete();
                seenCapUnion = nextSeen;
                this.layers.push({id: this.nextId++, zLo: zCapLo, zHi: Infinity, region: fresh});
              } else {
                fresh.delete();
              }
            } else {
              seenCapUnion = simp.translate(0, 0);
              this.layers.push({id: this.nextId++, zLo: zCapLo, zHi: Infinity, region: simp});
            }
          } else {
            simp.delete();
          }
        }

        // Record shaped tip zone [z, z + tipH] for BALL/BULL/pointed cutters
        if (tipH > 0.01) {
          this.tipEntries.push({
            id: this.nextId++,
            z,
            tipTop: z + tipH,
            tool: st,
            pieces: lv,
            cache: new Map(),
          });
        }
      }
    } finally {
      seenCapUnion?.delete();
    }
  }

  /**
   * Fast cache key identifying the exact set of prior-cleared layers (and effective tip radii)
   * covering `zMm`. Empty string `""` means nothing was cleared at `zMm`. Multi-Z-level operations
   * can cache and reuse 2D plans across consecutive Z levels with identical keys.
   */
  clearedKeyAtZ(zMm: number): string {
    if (this.disposed || this.isEmpty()) return '';
    const layerIds: number[] = [];
    for (const l of this.layers) {
      if (zMm >= l.zLo - IPW_Z_TOL && zMm <= l.zHi + IPW_Z_TOL) {
        layerIds.push(l.id);
      }
    }
    const tipParts: string[] = [];
    for (const t of this.tipEntries) {
      if (zMm >= t.z - IPW_Z_TOL && zMm < t.tipTop - IPW_Z_TOL) {
        const rEff = effectiveRadiusAtHeight(t.tool, Math.max(0, zMm - t.z));
        if (rEff > 0.01) {
          tipParts.push(`${t.id}:${Math.round(rEff * 100)}`);
        }
      }
    }
    if (layerIds.length == 0 && tipParts.length == 0) return '';
    return tipParts.length == 0 ? `L:${layerIds.join(',')}` : `L:${layerIds.join(',')}|T:${tipParts.join(',')}`;
  }

  /**
   * Returns a newly owned `CrossSection` representing the union of all prior-cleared XY footprints
   * covering `zMm` (within `0.02 mm` tolerance), or `null` if nothing was cleared at `zMm`.
   * Caller owns the returned `CrossSection` and must call `.delete()` on it.
   */
  clearedAtZ(zMm: number): CrossSection | null {
    if (this.disposed || this.isEmpty()) return null;
    const secs: CrossSection[] = [];

    for (const l of this.layers) {
      if (zMm >= l.zLo - IPW_Z_TOL && zMm <= l.zHi + IPW_Z_TOL) {
        secs.push(l.region);
      }
    }

    for (const t of this.tipEntries) {
      if (zMm >= t.z - IPW_Z_TOL && zMm < t.tipTop - IPW_Z_TOL) {
        const rEff = effectiveRadiusAtHeight(t.tool, Math.max(0, zMm - t.z));
        if (!(rEff > 0.01)) continue;
        const rKey = Math.round(rEff * 100);
        let cached = t.cache.get(rKey);
        if (cached === undefined) {
          const rQuant = rKey / 100;
          const polys: Poly2[] = [];
          for (const pc of t.pieces) {
            for (const poly of piecePolys(pc, rQuant)) polys.push(poly);
          }
          if (polys.length == 0) {
            cached = null;
          } else {
            const raw = unionSweepPolys(this.wasm, polys);
            const simp = raw.simplify(IPW_SIMPLIFY_TOL);
            raw.delete();
            if (!simp.isEmpty() && simp.area() > IPW_MIN_AREA) {
              cached = simp;
            } else {
              simp.delete();
              cached = null;
            }
          }
          t.cache.set(rKey, cached);
        }
        if (cached) secs.push(cached);
      }
    }

    if (secs.length == 0) return null;
    const res = secs.length == 1 ? secs[0].translate(0, 0) : unionCrossSections(this.wasm, secs);
    if (res.isEmpty() || res.area() < IPW_MIN_AREA) {
      res.delete();
      return null;
    }
    return res;
  }

  /**
   * Records `region` as cleared between `zLo` and `zHi` before any operation: space the setup's
   * starting solid leaves empty (in-process stock, [R190]). The IPW takes ownership of `region`.
   */
  addCleared(zLo: number, zHi: number, region: CrossSection): void {
    if (this.disposed) {
      region.delete();
      return;
    }
    this.layers.push({id: this.nextId++, zLo, zHi, region});
  }

  /** Releases all owned WASM `CrossSection` objects (idempotent). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const l of this.layers) {
      try { l.region.delete(); } catch { /* already deleted */ }
    }
    this.layers.length = 0;
    for (const t of this.tipEntries) {
      for (const cs of t.cache.values()) {
        if (cs) {
          try { cs.delete(); } catch { /* already deleted */ }
        }
      }
      t.cache.clear();
    }
    this.tipEntries.length = 0;
  }
}
