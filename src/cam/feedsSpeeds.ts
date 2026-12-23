import type {ToolParams} from '../machine/tools';

/**
 * Physics-based feeds & speeds engine with optional per-material overrides ([R270], [R271]):
 * - Each machine stores a 4-number cutting profile: rigidity (1–10), spindle power (W),
 *   max RPM, and max feed rate (mm/min), plus an optional min RPM and per-material override cuts.
 * - When a material has no override cuts in the tool's category, cutting parameters are computed
 *   automatically from realistic CNC material constants (surface speed Vc, reference chip load fz,
 *   specific cutting energy Kc, engagement factors), scaled by machine rigidity, tool diameter
 *   power law, flute count, cutter material (Carbide/Cobalt/HSS), tool category, and operation
 *   type, and capped to usable spindle power (75% of spindlePowerW) and machine RPM/feed limits.
 * - When the matched material has override cuts in the tool's category, those overrides combine
 *   with the live auto-computed machine-wide tool set (`effectiveToolSet`: `DEFAULT_TOOL_PRESETS`
 *   with the user's `profile.toolSet` edits) for that category (overridden rows use the user's cut;
 *   un-overridden rows use live `autoComputeCut`), plus any custom overrides, and interpolate/scale
 *   from that effective table for WYSIWYG consistency.
 * - Each cut stores its plunge as a % of its feed. A drill feeds only in Z: its feed is the down
 *   feed (plunge = feed), stepover does not apply and its stepdown is the peck depth.
 */

export type ReferenceToolCategory = 'endmill' | 'facemill' | 'drill' | 'chamfer' | 'woodruff' | 'thread';

export const REFERENCE_TOOL_CATEGORIES: { value: ReferenceToolCategory; label: string }[] = [
  {value: 'endmill', label: 'Endmill'},
  {value: 'facemill', label: 'Face mill'},
  {value: 'drill', label: 'Drill'},
  {value: 'chamfer', label: 'Chamfer / V'},
  {value: 'woodruff', label: 'Woodruff'},
  {value: 'thread', label: 'Thread mill'},
];

export interface DefaultToolPreset {
  id: string;
  category: ReferenceToolCategory;
  diameterMm: number;
  flutes: number;
  cutterMaterial: string;
}

/** Ordered default shop tool presets shown live (read-only) for every material unless overridden ([R270]). */
export const DEFAULT_TOOL_PRESETS: readonly DefaultToolPreset[] = [
  {id: 'endmill-1-8', category: 'endmill', diameterMm: 3.175, flutes: 3, cutterMaterial: 'Carbide'},
  {id: 'endmill-1-4', category: 'endmill', diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide'},
  {id: 'endmill-3-8', category: 'endmill', diameterMm: 9.525, flutes: 3, cutterMaterial: 'Carbide'},
  {id: 'endmill-1-2', category: 'endmill', diameterMm: 12.7, flutes: 3, cutterMaterial: 'Carbide'},
  {id: 'facemill-50', category: 'facemill', diameterMm: 50, flutes: 4, cutterMaterial: 'Carbide'},
  {id: 'drill-1-8', category: 'drill', diameterMm: 3.175, flutes: 2, cutterMaterial: 'HSS'},
  {id: 'drill-1-4', category: 'drill', diameterMm: 6.35, flutes: 2, cutterMaterial: 'HSS'},
  {id: 'chamfer-1-4', category: 'chamfer', diameterMm: 6.35, flutes: 2, cutterMaterial: 'Carbide'},
  {id: 'woodruff-1-2', category: 'woodruff', diameterMm: 12.7, flutes: 4, cutterMaterial: 'Carbide'},
  {id: 'thread-6', category: 'thread', diameterMm: 6, flutes: 3, cutterMaterial: 'Carbide'},
];

/**
 * A machine-wide edit of one `DEFAULT_TOOL_PRESETS` tool definition ([R270]): the user's own tool
 * replacing that default row's category, diameter, flutes and cutter material for every material.
 */
export interface ToolSetEntry {
  presetId: string;
  category: ReferenceToolCategory;
  diameterMm: number;
  flutes: number;
  cutterMaterial: string;
}

export interface ReferenceCut {
  id: string;
  /** Optional `DEFAULT_TOOL_PRESETS` id when this override replaces a default preset row. */
  presetId?: string;
  category: ReferenceToolCategory;
  /** Reference tool diameter in mm (> 0). */
  diameterMm: number;
  /** Reference flute count (integer 1..32). */
  flutes: number;
  /** Reference cutter material ('Carbide' | 'HSS' | 'Cobalt'). */
  cutterMaterial: string;
  /** Spindle speed in RPM (> 0). */
  spindleRpm: number;
  /** Cutting feed rate in mm/min (> 0); for drills, the Z (down) feed. */
  feedMmPerMin: number;
  /** Plunge / ramp feed as an integer % of `feedMmPerMin` (1..100); drills plunge at their feed. */
  plungePct: number;
  /** Axial stepdown (or peck depth for drills) in mm (> 0). */
  stepdownMm: number;
  /** Radial stepover % of diameter (1..100); not used by drills. */
  stepoverPct: number;
}

export interface MaterialPreset {
  id: string;
  name: string;
  /** Optional relative scaling hints for custom materials without a built-in template. */
  rpmScale?: number;
  feedScale?: number;
  stepdownScale?: number;
  /** Optional per-material override cuts (empty by default: physics engine computes automatically). */
  cuts: ReferenceCut[];
}

export interface MachineCuttingProfile {
  version: 1;
  /** Machine rigidity on a 1..10 scale (1–3 light router, 4–6 benchtop mill, 7–10 rigid mill / VMC). */
  rigidity: number;
  /** Spindle motor power in Watts; caps MRR so large cutters / deep cuts don't stall the spindle. */
  spindlePowerW: number;
  /** Optional minimum spindle speed in RPM (defaults to 500 internally when clamping). */
  minRpm?: number;
  /** Maximum spindle speed in RPM. */
  maxRpm: number;
  /** Maximum cutting feed rate in mm/min. */
  maxFeedMmPerMin: number;
  /**
   * Optional machine-wide edits of the default tool rows (shared by all materials, [R270]); absent
   * or missing entries fall back to `DEFAULT_TOOL_PRESETS`. See `effectiveToolSet()`.
   */
  toolSet?: ToolSetEntry[];
  materials: MaterialPreset[];
}

export interface MaterialTemplate {
  id: string;
  name: string;
  keywords: string[];
  /** Carbide baseline surface speed Vc in m/min. */
  vcMPerMin: number;
  /** Carbide baseline chip load fz (mm/tooth) at reference diameter D = 6.35 mm. */
  fzRefMm: number;
  /** Specific cutting energy Kc in N/mm² (MPa). */
  kcNPerMm2: number;
  /** Base endmill axial depth of cut as a fraction of tool diameter (at rigidity 5). */
  docRatio: number;
  /** Base endmill radial stepover % of tool diameter (at rigidity 5). */
  wocPct: number;
  /** Scale factors relative to Aluminum (6061) baseline. */
  rpmScale: number;
  feedScale: number;
  stepdownScale: number;
}

export const DEFAULT_RIGIDITY = 5;
export const DEFAULT_SPINDLE_POWER_W = 1500;
export const DEFAULT_MIN_RPM = 500;
export const DEFAULT_MAX_RPM = 6000;
export const DEFAULT_MAX_FEED_MM_PER_MIN = 2000;

const REF_DIA_MM = 6.35;
const USABLE_SPINDLE_POWER_FRACTION = 0.75;

export const MATERIAL_TEMPLATES: readonly MaterialTemplate[] = [
  {
    id: 'aluminum-6061', name: 'Aluminum (6061)', keywords: ['6061', 'aluminum', 'aluminium', 'alu'],
    vcMPerMin: 115, fzRefMm: 0.055, kcNPerMm2: 800, docRatio: 0.40, wocPct: 40,
    rpmScale: 1.0, feedScale: 1.0, stepdownScale: 1.0,
  },
  {
    id: 'aluminum-7075', name: 'Aluminum (7075)', keywords: ['7075'],
    vcMPerMin: 105, fzRefMm: 0.050, kcNPerMm2: 900, docRatio: 0.36, wocPct: 40,
    rpmScale: 0.9, feedScale: 0.9, stepdownScale: 0.85,
  },
  {
    id: 'mild-steel', name: 'Mild Steel (1018)', keywords: ['1018', 'mild steel', 'a36', 'steel', 'crs', 'hrs'],
    vcMPerMin: 50, fzRefMm: 0.032, kcNPerMm2: 2200, docRatio: 0.22, wocPct: 35,
    rpmScale: 0.48, feedScale: 0.34, stepdownScale: 0.38,
  },
  {
    id: 'alloy-steel', name: 'Alloy Steel (4140)', keywords: ['4140', '4340', 'alloy steel', 'tool steel', 'o1', 'a2', 'd2'],
    vcMPerMin: 40, fzRefMm: 0.026, kcNPerMm2: 2500, docRatio: 0.18, wocPct: 30,
    rpmScale: 0.38, feedScale: 0.25, stepdownScale: 0.30,
  },
  {
    id: 'stainless-304', name: 'Stainless Steel (304)', keywords: ['304', '316', 'stainless', 'ss'],
    vcMPerMin: 30, fzRefMm: 0.024, kcNPerMm2: 2600, docRatio: 0.15, wocPct: 25,
    rpmScale: 0.28, feedScale: 0.20, stepdownScale: 0.25,
  },
  {
    id: 'brass-360', name: 'Brass (360)', keywords: ['brass', '360', 'bronze'],
    vcMPerMin: 100, fzRefMm: 0.050, kcNPerMm2: 700, docRatio: 0.38, wocPct: 40,
    rpmScale: 0.90, feedScale: 0.85, stepdownScale: 0.80,
  },
  {
    id: 'copper', name: 'Copper', keywords: ['copper', 'c110'],
    vcMPerMin: 80, fzRefMm: 0.040, kcNPerMm2: 1100, docRatio: 0.28, wocPct: 35,
    rpmScale: 0.70, feedScale: 0.65, stepdownScale: 0.60,
  },
  {
    id: 'delrin-acetal', name: 'Delrin / Acetal', keywords: ['delrin', 'acetal', 'pom', 'plastic', 'hdpe', 'acrylic', 'nylon', 'peek'],
    vcMPerMin: 150, fzRefMm: 0.075, kcNPerMm2: 350, docRatio: 0.60, wocPct: 45,
    rpmScale: 1.25, feedScale: 1.35, stepdownScale: 1.25,
  },
  {
    id: 'hardwood', name: 'Hardwood', keywords: ['wood', 'hardwood', 'walnut', 'maple', 'oak', 'plywood', 'mdf'],
    vcMPerMin: 170, fzRefMm: 0.090, kcNPerMm2: 200, docRatio: 0.65, wocPct: 45,
    rpmScale: 1.40, feedScale: 1.60, stepdownScale: 1.25,
  },
  {
    id: 'titanium', name: 'Titanium (Grade 5)', keywords: ['titanium', 'ti64', '6al4v'],
    vcMPerMin: 22, fzRefMm: 0.022, kcNPerMm2: 1800, docRatio: 0.14, wocPct: 25,
    rpmScale: 0.20, feedScale: 0.16, stepdownScale: 0.22,
  },
];

export interface FeedsSpeedsRequest {
  materialName?: string;
  tool: Partial<ToolParams> & { diameterMm?: number };
  opType?: string;
}

export interface AutoComputeCutSpec {
  category?: ReferenceToolCategory;
  type?: string;
  diameterMm?: number;
  flutes?: number;
  cutterMaterial?: string;
  fluteLengthMm?: number;
  opType?: string;
}

export interface FeedsSpeedsResult {
  spindleRpm: number;
  feedMmPerMin: number;
  plungeFeedMmPerMin: number;
  stepdownMm: number;
  stepoverPct: number;
  peckDepthMm?: number;
  category: ReferenceToolCategory;
  matchedMaterial: string;
  interpolated: boolean;
  sourceRefDiametersMm: number[];
}

const CUTTER_MAT_FACTORS: Record<string, { vc: number; fz: number }> = {
  carbide: {vc: 1.0, fz: 1.0},
  cobalt: {vc: 0.55, fz: 0.85},
  hss: {vc: 0.45, fz: 0.80},
};

function cutterFactor(mat: string | undefined): { vc: number; fz: number } {
  const key = (mat ?? 'carbide').trim().toLowerCase();
  if (key.includes('hss') || key.includes('high speed')) return CUTTER_MAT_FACTORS.hss;
  if (key.includes('cobalt') || key.includes('m42')) return CUTTER_MAT_FACTORS.cobalt;
  return CUTTER_MAT_FACTORS.carbide;
}

function roundTo(v: number, step: number): number {
  return Math.round(v / step) * step;
}

function roundDecimals(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function slugifyMaterialId(name: string, existingIds: readonly string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'material';
  const taken = new Set(existingIds);
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const cand = `${base}-${i}`;
    if (!taken.has(cand)) return cand;
  }
}

export function nextCutId(existingIds: readonly string[]): string {
  const taken = new Set(existingIds);
  for (let i = 1; ; i++) {
    const id = `cut-${i}`;
    if (!taken.has(id)) return id;
  }
}

/** Maps any TouchNC tool type (or opType hint) into one of the 6 tool categories. */
export function categoryForTool(type?: string, opType?: string): ReferenceToolCategory {
  const t = (type ?? '').trim().toUpperCase();
  const op = (opType ?? '').trim().toLowerCase();
  if (t == 'FACE') return 'facemill';
  if (t == 'DRILL' || t == 'SPOT_DRILL' || t == 'CENTER' || t == 'REAMER') return 'drill';
  if (t == 'CHAMFER' || t == 'V' || t == 'ENGRAVER' || t == 'COUNTER') return 'chamfer';
  if (t == 'WOODRUFF' || t == 'KEYSEAT' || t == 'T_SLOT' || t == 'TSLOT' || t == 'SLOTTER') return 'woodruff';
  if (t == 'THREAD_MILL' || t == 'THREAD_SP' || t == 'THREAD_MP' || t == 'TAP') return 'thread';
  if (op == 'woodruff') return 'woodruff';
  if (!t && op) {
    if (op == 'drill' || op == 'spot_drill' || op == 'ream') return 'drill';
    if (op == 'chamfer' || op == 'engrave') return 'chamfer';
    if (op == 'thread_mill') return 'thread';
  }
  return 'endmill';
}

/** Plunge % of a new cut, or of a cut switched to `cat`: drills plunge at their feed ([R270]). */
export function defaultPlungePct(cat: ReferenceToolCategory): number {
  switch (cat) {
    case 'drill': return 100;
    case 'facemill': return 22;
    case 'chamfer': return 35;
    case 'woodruff': return 30;
    case 'thread': return 35;
    default: return 30;
  }
}

/** Stepover % of a cut without one, or of a cut switched from `drill` to `cat` ([R270]). */
export function defaultStepoverPct(cat: ReferenceToolCategory): number {
  switch (cat) {
    case 'facemill': return 65;
    case 'drill': return 100;
    case 'chamfer': return 50;
    case 'woodruff': return 25;
    case 'thread': return 20;
    default: return 40;
  }
}

function defaultToolSpecForCategory(cat: ReferenceToolCategory): { diameterMm: number; flutes: number; cutterMaterial: string } {
  switch (cat) {
    case 'facemill': return {diameterMm: 50, flutes: 4, cutterMaterial: 'Carbide'};
    case 'drill': return {diameterMm: 6.35, flutes: 2, cutterMaterial: 'HSS'};
    case 'chamfer': return {diameterMm: 6.35, flutes: 2, cutterMaterial: 'Carbide'};
    case 'woodruff': return {diameterMm: 12, flutes: 6, cutterMaterial: 'Carbide'};
    case 'thread': return {diameterMm: 6, flutes: 3, cutterMaterial: 'Carbide'};
    default: return {diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide'};
  }
}

function defaultFlutesForCategory(cat: ReferenceToolCategory): number {
  return defaultToolSpecForCategory(cat).flutes;
}

/** Diameter (mm) and flute ranges a tool of each category plausibly has ([R270]). */
const CATEGORY_TOOL_RANGES: Record<ReferenceToolCategory, { minDia: number; maxDia: number; minFl: number; maxFl: number }> = {
  endmill: {minDia: 0.2, maxDia: 40, minFl: 1, maxFl: 8},
  facemill: {minDia: 16, maxDia: 315, minFl: 2, maxFl: 20},
  drill: {minDia: 0.2, maxDia: 40, minFl: 1, maxFl: 4},
  chamfer: {minDia: 1, maxDia: 50, minFl: 1, maxFl: 8},
  woodruff: {minDia: 6, maxDia: 100, minFl: 2, maxFl: 16},
  thread: {minDia: 1, maxDia: 40, minFl: 1, maxFl: 8},
};

/** Whether a tool's diameter and flute count suit `category` (see `CATEGORY_TOOL_RANGES`). */
export function toolGeometrySuitsCategory(
    category: ReferenceToolCategory,
    diameterMm: number,
    flutes: number,
): boolean {
  const r = CATEGORY_TOOL_RANGES[category];
  return diameterMm >= r.minDia && diameterMm <= r.maxDia && flutes >= r.minFl && flutes <= r.maxFl;
}

const TOOL_SET_MAX_DIA_MM = 500;
const TOOL_SET_MAX_FLUTES = 32;

/**
 * The machine-wide tool set ([R270]): every `DEFAULT_TOOL_PRESETS` row in order, with the user's
 * `profile.toolSet` edits merged over its category, diameter, flutes and cutter material.
 */
export function effectiveToolSet(profile: Pick<MachineCuttingProfile, 'toolSet'>): DefaultToolPreset[] {
  const edits = new Map((profile.toolSet ?? []).map(e => [e.presetId, e]));
  return DEFAULT_TOOL_PRESETS.map(p => {
    const e = edits.get(p.id);
    if (!e) return {...p};
    return {
      id: p.id,
      category: e.category,
      diameterMm: e.diameterMm,
      flutes: e.flutes,
      cutterMaterial: e.cutterMaterial,
    };
  });
}

/**
 * Sets the machine-wide definition of default tool row `presetId` ([R270]); an entry equal to the
 * built-in preset is removed so `profile.toolSet` only holds real edits. Unknown ids are ignored.
 */
export function setToolSetEntry(
    profile: MachineCuttingProfile,
    presetId: string,
    tool: Pick<ToolSetEntry, 'category' | 'diameterMm' | 'flutes' | 'cutterMaterial'>,
): void {
  const preset = DEFAULT_TOOL_PRESETS.find(p => p.id == presetId);
  if (!preset) return;
  const rest = (profile.toolSet ?? []).filter(e => e.presetId != presetId);
  const isDefault = tool.category == preset.category
      && Math.abs(tool.diameterMm - preset.diameterMm) < 1e-9
      && tool.flutes == preset.flutes
      && tool.cutterMaterial == preset.cutterMaterial;
  if (!isDefault) {
    rest.push({
      presetId,
      category: tool.category,
      diameterMm: tool.diameterMm,
      flutes: tool.flutes,
      cutterMaterial: tool.cutterMaterial,
    });
  }
  // Keep `DEFAULT_TOOL_PRESETS` order for a stable machine.json.
  const order = new Map(DEFAULT_TOOL_PRESETS.map((p, i) => [p.id, i]));
  rest.sort((a, b) => (order.get(a.presetId) ?? 0) - (order.get(b.presetId) ?? 0));
  if (rest.length > 0) {
    profile.toolSet = rest;
  } else {
    delete profile.toolSet;
  }
}

/**
 * Switches a tool definition to `category` ([R270]): keeps its diameter, flutes and cutter material
 * when they suit the new category, otherwise applies that category's default Ø/FL/Cutter (the
 * `setReferenceCutCategory` defaults).
 */
export function withToolCategory<T extends { category: ReferenceToolCategory; diameterMm: number; flutes: number; cutterMaterial: string }>(
    tool: T,
    category: ReferenceToolCategory,
): T {
  if (toolGeometrySuitsCategory(category, tool.diameterMm, tool.flutes)) {
    return {...tool, category};
  }
  return {...tool, category, ...defaultToolSpecForCategory(category)};
}

function sanitizeToolSet(raw: unknown): ToolSetEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolSetEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item != 'object') continue;
    const r = item as Record<string, unknown>;
    const preset = DEFAULT_TOOL_PRESETS.find(p => p.id == r.presetId);
    if (!preset || seen.has(preset.id)) continue;
    seen.add(preset.id);
    const category = VALID_CATEGORIES.has(r.category as ReferenceToolCategory)
        ? (r.category as ReferenceToolCategory)
        : preset.category;
    const diameterMm = typeof r.diameterMm == 'number' && Number.isFinite(r.diameterMm) && r.diameterMm > 0
        ? Math.min(r.diameterMm, TOOL_SET_MAX_DIA_MM)
        : preset.diameterMm;
    const flutes = typeof r.flutes == 'number' && Number.isFinite(r.flutes) && r.flutes >= 1
        ? clamp(Math.round(r.flutes), 1, TOOL_SET_MAX_FLUTES)
        : preset.flutes;
    const cutterMaterial = typeof r.cutterMaterial == 'string' && r.cutterMaterial.trim()
        ? r.cutterMaterial.trim().slice(0, 24)
        : preset.cutterMaterial;
    const unchanged = category == preset.category && diameterMm == preset.diameterMm
        && flutes == preset.flutes && cutterMaterial == preset.cutterMaterial;
    if (unchanged) continue;
    out.push({presetId: preset.id, category, diameterMm, flutes, cutterMaterial});
  }
  const order = new Map(DEFAULT_TOOL_PRESETS.map((p, i) => [p.id, i]));
  return out.sort((a, b) => (order.get(a.presetId) ?? 0) - (order.get(b.presetId) ?? 0));
}

/**
 * Changes an override cut's category ([R270]).
 * When `profile` is provided, pre-fills sensible default diameter, flutes, cutter material, and
 * physics-computed feed/plunge/stepdown/stepover/RPM via `autoComputeCut`.
 * Without `profile`, updates `plungePct` and `stepoverPct` for drill transitions.
 */
export function setReferenceCutCategory(
    cut: ReferenceCut,
    category: ReferenceToolCategory,
    profile?: MachineCuttingProfile,
    materialName?: string,
): void {
  if (profile) {
    const fresh = autoComputeCut(profile, materialName, {category}, cut.id);
    cut.category = fresh.category;
    cut.diameterMm = fresh.diameterMm;
    cut.flutes = fresh.flutes;
    cut.cutterMaterial = fresh.cutterMaterial;
    cut.spindleRpm = fresh.spindleRpm;
    cut.feedMmPerMin = fresh.feedMmPerMin;
    cut.plungePct = fresh.plungePct;
    cut.stepdownMm = fresh.stepdownMm;
    cut.stepoverPct = fresh.stepoverPct;
    return;
  }
  const wasDrill = cut.category == 'drill';
  cut.category = category;
  if (category == 'drill') {
    cut.plungePct = 100;
    cut.stepoverPct = 100;
  } else if (wasDrill) {
    cut.plungePct = defaultPlungePct(category);
    cut.stepoverPct = defaultStepoverPct(category);
  }
}

/** Scales a list of reference cuts by relative RPM/feed/stepdown ratios (clamped to machine limits). */
export function scaleReferenceCuts(
    sourceCuts: readonly ReferenceCut[],
    scales: { rpmScale: number; feedScale: number; stepdownScale: number },
    idPrefix: string,
    limits?: { minRpm?: number; maxRpm?: number; maxFeedMmPerMin?: number },
): ReferenceCut[] {
  const maxRpm = limits?.maxRpm ?? DEFAULT_MAX_RPM;
  const minRpm = Math.min(limits?.minRpm ?? DEFAULT_MIN_RPM, maxRpm);
  const maxFeed = limits?.maxFeedMmPerMin ?? DEFAULT_MAX_FEED_MM_PER_MIN;
  return sourceCuts.map((c, idx) => {
    const rpm = clamp(Math.max(100, roundTo(c.spindleRpm * scales.rpmScale, 50)), minRpm, maxRpm);
    const feed = clamp(Math.max(10, roundTo(c.feedMmPerMin * scales.feedScale, 10)), 10, maxFeed);
    const stepdown = Math.max(0.1, roundDecimals(c.stepdownMm * scales.stepdownScale, 2));
    return {
      ...c,
      id: `${idPrefix}-${idx + 1}`,
      spindleRpm: rpm,
      feedMmPerMin: feed,
      stepdownMm: stepdown,
    };
  });
}

/**
 * Builds a new MaterialPreset from a template (or custom name).
 * Starts with an empty overrides list (`cuts: []`) so the physics engine computes feeds & speeds
 * automatically from machine settings until the user adds a tool override.
 */
export function buildMaterialFromTemplate(
    template: Pick<MaterialTemplate, 'name' | 'rpmScale' | 'feedScale' | 'stepdownScale'>,
    existingMaterials: readonly MaterialPreset[],
    _limits?: { minRpm?: number; maxRpm?: number; maxFeedMmPerMin?: number },
): MaterialPreset {
  const id = slugifyMaterialId(template.name, existingMaterials.map(m => m.id));
  return {
    id,
    name: template.name,
    rpmScale: template.rpmScale,
    feedScale: template.feedScale,
    stepdownScale: template.stepdownScale,
    cuts: [],
  };
}

/** Built-in starter machine profile (typical benchtop mill) with empty per-material overrides. */
export function defaultMachineCuttingProfile(): MachineCuttingProfile {
  return {
    version: 1,
    rigidity: DEFAULT_RIGIDITY,
    spindlePowerW: DEFAULT_SPINDLE_POWER_W,
    maxRpm: DEFAULT_MAX_RPM,
    maxFeedMmPerMin: DEFAULT_MAX_FEED_MM_PER_MIN,
    materials: [
      {
        id: 'aluminum-6061',
        name: 'Aluminum (6061)',
        rpmScale: 1.0,
        feedScale: 1.0,
        stepdownScale: 1.0,
        cuts: [],
      },
      {
        id: 'mild-steel',
        name: 'Mild Steel (1018)',
        rpmScale: 0.48,
        feedScale: 0.34,
        stepdownScale: 0.38,
        cuts: [],
      },
    ],
  };
}

const VALID_CATEGORIES = new Set<ReferenceToolCategory>([
  'endmill', 'facemill', 'drill', 'chamfer', 'woodruff', 'thread',
]);

export function sanitizeReferenceCut(raw: unknown, fallbackId: string): ReferenceCut | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const category = VALID_CATEGORIES.has(r.category as ReferenceToolCategory)
      ? (r.category as ReferenceToolCategory)
      : 'endmill';
  const pos = (v: unknown, max: number) => (typeof v == 'number' && Number.isFinite(v) && v > 0 && v <= max ? v : undefined);
  const diameterMm = pos(r.diameterMm, 500);
  const spindleRpm = pos(r.spindleRpm, 100000);
  let feedMmPerMin = pos(r.feedMmPerMin, 50000);
  const stepdownMm = pos(r.stepdownMm, 500);
  if (diameterMm == undefined || spindleRpm == undefined || feedMmPerMin == undefined || stepdownMm == undefined) {
    return undefined;
  }
  // Plunge is stored as an integer % of feed. Legacy cuts store an absolute `plungeFeedMmPerMin`
  // instead; a legacy drill plunged (drilled) at that plunge feed, so it becomes the drill's feed.
  let plungePct = pos(r.plungePct, 100) != undefined ? clamp(Math.round(r.plungePct as number), 1, 100) : undefined;
  const legacyPlunge = pos(r.plungeFeedMmPerMin, 50000);
  if (plungePct == undefined && legacyPlunge != undefined) {
    if (category == 'drill') feedMmPerMin = legacyPlunge;
    plungePct = clamp(Math.round((legacyPlunge / feedMmPerMin) * 100), 1, 100);
  }
  const flutes = typeof r.flutes == 'number' && Number.isInteger(r.flutes) && r.flutes >= 1 && r.flutes <= 32
      ? r.flutes
      : defaultFlutesForCategory(category);
  const stepoverPct = pos(r.stepoverPct, 100) ?? defaultStepoverPct(category);
  const cutterMaterial = typeof r.cutterMaterial == 'string' && r.cutterMaterial.trim()
      ? r.cutterMaterial.trim().slice(0, 24)
      : 'Carbide';
  const id = typeof r.id == 'string' && r.id.trim() ? r.id.trim().slice(0, 48) : fallbackId;
  const presetId = typeof r.presetId == 'string' && r.presetId.trim()
      ? r.presetId.trim().slice(0, 48)
      : undefined;
  return {
    id,
    ...(presetId != undefined ? {presetId} : {}),
    category,
    diameterMm,
    flutes,
    cutterMaterial,
    spindleRpm,
    feedMmPerMin,
    plungePct: plungePct ?? defaultPlungePct(category),
    stepdownMm,
    stepoverPct,
  };
}

export function sanitizeMachineProfile(raw: unknown): MachineCuttingProfile {
  const def = defaultMachineCuttingProfile();
  if (!raw || typeof raw != 'object') return def;
  const r = raw as Record<string, unknown>;
  const pos = (v: unknown, max: number) => (typeof v == 'number' && Number.isFinite(v) && v > 0 && v <= max ? v : undefined);
  const rigidityRaw = typeof r.rigidity == 'number' && Number.isFinite(r.rigidity) && r.rigidity >= 1 && r.rigidity <= 10
      ? roundDecimals(r.rigidity, 1)
      : def.rigidity;
  const spindlePowerRaw = pos(r.spindlePowerW, 100000);
  const spindlePowerW = spindlePowerRaw != undefined && spindlePowerRaw >= 50 ? Math.round(spindlePowerRaw) : def.spindlePowerW;
  const maxRpm = pos(r.maxRpm, 100000) ?? def.maxRpm;
  const minRpmRaw = pos(r.minRpm, 100000);
  const minRpm = minRpmRaw != undefined ? Math.min(minRpmRaw, maxRpm) : undefined;
  const maxFeedMmPerMin = pos(r.maxFeedMmPerMin, 100000) ?? def.maxFeedMmPerMin;
  const toolSet = sanitizeToolSet(r.toolSet);
  const materials: MaterialPreset[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(r.materials)) {
    for (let i = 0; i < r.materials.length; i++) {
      const m = r.materials[i];
      if (!m || typeof m != 'object') continue;
      const mr = m as Record<string, unknown>;
      const rawName = typeof mr.name == 'string' ? mr.name.trim().slice(0, 48) : '';
      const name = rawName == 'Aluminum 6061' ? 'Aluminum (6061)'
          : rawName == 'Aluminum 7075' ? 'Aluminum (7075)'
          : rawName;
      if (!name) continue;
      const rawId = typeof mr.id == 'string' && mr.id.trim() ? mr.id.trim().slice(0, 48) : slugifyMaterialId(name, [...seenIds]);
      const id = seenIds.has(rawId) ? slugifyMaterialId(name, [...seenIds]) : rawId;
      seenIds.add(id);
      const cuts: ReferenceCut[] = [];
      if (Array.isArray(mr.cuts)) {
        for (let j = 0; j < mr.cuts.length; j++) {
          const c = sanitizeReferenceCut(mr.cuts[j], `${id}-cut-${j + 1}`);
          if (c) cuts.push(c);
        }
      }
      materials.push({
        id,
        name,
        ...(pos(mr.rpmScale, 10) != undefined ? {rpmScale: pos(mr.rpmScale, 10)} : {}),
        ...(pos(mr.feedScale, 10) != undefined ? {feedScale: pos(mr.feedScale, 10)} : {}),
        ...(pos(mr.stepdownScale, 10) != undefined ? {stepdownScale: pos(mr.stepdownScale, 10)} : {}),
        cuts,
      });
    }
  }
  return {
    version: 1,
    rigidity: rigidityRaw,
    spindlePowerW,
    ...(minRpm != undefined ? {minRpm} : {}),
    maxRpm,
    maxFeedMmPerMin,
    ...(toolSet.length > 0 ? {toolSet} : {}),
    materials: materials.length > 0 ? materials : def.materials,
  };
}

const BROAD_FAMILY_KEYWORDS = new Set(['aluminum', 'aluminium', 'alu', 'steel', 'wood']);

function matchMaterialTemplate(name: string): MaterialTemplate | undefined {
  const q = name.trim().toLowerCase();
  if (!q) return undefined;
  const exact = MATERIAL_TEMPLATES.find(t => t.id == q || t.name.toLowerCase() == q);
  if (exact) return exact;
  // Prefer specific grade/alloy keywords (e.g. "7075", "4140", "304") over broad family words ("aluminum", "steel").
  const specific = MATERIAL_TEMPLATES.find(t =>
      t.keywords.some(kw => !BROAD_FAMILY_KEYWORDS.has(kw) && q.includes(kw)),
  );
  if (specific) return specific;
  return MATERIAL_TEMPLATES.find(t => t.keywords.some(kw => q.includes(kw)));
}

interface ResolvedMaterial {
  /** Directly matched preset in `profile.materials` (undefined when requesting an unconfigured template material). */
  directPreset?: MaterialPreset;
  /** Display label for `matchedMaterial`. */
  label: string;
  /** Physics template constants for automatic calculation. */
  template: MaterialTemplate;
  /** Optional relative scale for a custom material not matching any built-in template. */
  customScale: { rpm: number; feed: number; doc: number };
}

function resolveMaterial(profile: MachineCuttingProfile, materialName?: string): ResolvedMaterial {
  const materials = profile.materials.length > 0 ? profile.materials : defaultMachineCuttingProfile().materials;
  const aluTmpl = MATERIAL_TEMPLATES[0];
  const fromPreset = (preset: MaterialPreset): ResolvedMaterial => {
    const tmpl = matchMaterialTemplate(preset.name);
    if (tmpl) {
      return {directPreset: preset, label: preset.name, template: tmpl, customScale: {rpm: 1, feed: 1, doc: 1}};
    }
    return {
      directPreset: preset,
      label: preset.name,
      template: aluTmpl,
      customScale: {
        rpm: preset.rpmScale ?? 1,
        feed: preset.feedScale ?? 1,
        doc: preset.stepdownScale ?? 1,
      },
    };
  };

  const q = (materialName ?? '').trim().toLowerCase();
  if (!q) return fromPreset(materials[0]);

  // 1. Exact ID or name match
  const exact = materials.find(m => m.id.toLowerCase() == q || m.name.toLowerCase() == q);
  if (exact) return fromPreset(exact);

  // 2. Substring match on configured material names (e.g. "6061" -> "Aluminum (6061)")
  const sub = materials.find(m => m.name.toLowerCase().includes(q) || q.includes(m.name.toLowerCase()));
  if (sub) return fromPreset(sub);

  // 3. Built-in material template match
  const tmpl = matchMaterialTemplate(q);
  if (tmpl) {
    const byTmpl = materials.find(m => matchMaterialTemplate(m.name)?.id == tmpl.id);
    if (byTmpl) return fromPreset(byTmpl);
    return {
      directPreset: undefined,
      label: tmpl.name,
      template: tmpl,
      customScale: {rpm: 1, feed: 1, doc: 1},
    };
  }

  return fromPreset(materials[0]);
}

/** Finds the best matching MaterialPreset in `profile` (plus optional relative scaling if unconfigured). */
export function resolveMaterialPreset(
    profile: MachineCuttingProfile,
    materialName?: string,
): { preset: MaterialPreset; label: string; scale: { rpm: number; feed: number; doc: number } } {
  const materials = profile.materials.length > 0 ? profile.materials : defaultMachineCuttingProfile().materials;
  const resolved = resolveMaterial(profile, materialName);
  if (resolved.directPreset) {
    return {preset: resolved.directPreset, label: resolved.label, scale: {rpm: 1, feed: 1, doc: 1}};
  }
  const base = materials.find(m => m.cuts.length > 0) ?? materials[0];
  const baseTmpl = matchMaterialTemplate(base.name);
  const bRpm = base.rpmScale ?? baseTmpl?.rpmScale ?? 1;
  const bFeed = base.feedScale ?? baseTmpl?.feedScale ?? 1;
  const bDoc = base.stepdownScale ?? baseTmpl?.stepdownScale ?? 1;
  return {
    preset: base,
    label: resolved.label,
    scale: {
      rpm: resolved.template.rpmScale / bRpm,
      feed: resolved.template.feedScale / bFeed,
      doc: resolved.template.stepdownScale / bDoc,
    },
  };
}

/** Rigidity scaling factors anchored at rigidity 5 -> 1.0x across 1..10. */
function rigidityFactors(rigidity: number): { ap: number; ae: number; fz: number } {
  const r = clamp(Number.isFinite(rigidity) ? rigidity : DEFAULT_RIGIDITY, 1, 10);
  if (r <= 5) {
    const t = (r - 1) / 4;
    return {
      ap: 0.35 + (1.0 - 0.35) * t,
      ae: 0.70 + (1.0 - 0.70) * t,
      fz: 0.75 + (1.0 - 0.75) * t,
    };
  }
  const t = (r - 5) / 5;
  return {
    ap: 1.0 + (1.80 - 1.0) * t,
    ae: 1.0 + (1.25 - 1.0) * t,
    fz: 1.0 + (1.20 - 1.0) * t,
  };
}

interface CategoryPhysics {
  vcMul: number;
  fzMul: number;
  plungePct: number;
  baseStepdown: (dia: number, mat: MaterialTemplate) => number;
  baseStepoverPct: (mat: MaterialTemplate) => number;
}

const CATEGORY_PHYSICS: Record<ReferenceToolCategory, CategoryPhysics> = {
  endmill: {
    vcMul: 1.0,
    fzMul: 1.0,
    plungePct: 30,
    baseStepdown: (dia, mat) => dia * mat.docRatio,
    baseStepoverPct: mat => mat.wocPct,
  },
  facemill: {
    vcMul: 1.6,
    fzMul: 1.3,
    plungePct: 22,
    baseStepdown: (dia, mat) => clamp(0.06 * dia, 0.8, 4.5) * (mat.docRatio / 0.40),
    baseStepoverPct: () => 65,
  },
  drill: {
    vcMul: 0.85,
    fzMul: 0.85,
    plungePct: 100,
    baseStepdown: (dia, mat) => dia * clamp(mat.docRatio * 1.25, 0.2, 0.75),
    baseStepoverPct: () => 100,
  },
  chamfer: {
    vcMul: 0.90,
    fzMul: 0.75,
    plungePct: 35,
    baseStepdown: (dia, mat) => clamp(0.25 * dia, 0.5, 3.0) * (mat.docRatio / 0.40),
    baseStepoverPct: () => 50,
  },
  woodruff: {
    vcMul: 0.75,
    fzMul: 0.50,
    plungePct: 30,
    baseStepdown: (dia, mat) => clamp(0.18 * dia, 0.4, 3.0) * (mat.docRatio / 0.40),
    baseStepoverPct: () => 25,
  },
  thread: {
    vcMul: 0.75,
    fzMul: 0.45,
    plungePct: 35,
    baseStepdown: (dia, mat) => clamp(0.15 * dia, 0.3, 2.0) * (mat.docRatio / 0.40),
    baseStepoverPct: () => 20,
  },
};

function applyOpModifiers(
    op: string,
    dia: number,
    fluteLengthMm: number | undefined,
    state: { rpm: number; feed: number; stepdown: number; stepoverPct: number },
): void {
  if (op == 'adaptive') {
    state.stepdown = Math.min(state.stepdown * 1.5, dia * 2);
    state.stepoverPct = Math.min(state.stepoverPct, 18);
    state.feed *= 1.2;
  } else if (op == 'slot') {
    state.stepdown *= 0.75;
    state.feed *= 0.85;
  } else if (op == 'contour') {
    state.rpm *= 1.08;
    state.feed *= 0.9;
    state.stepdown *= 1.2;
  } else if (op == 'finish') {
    state.rpm *= 1.1;
    state.feed *= 0.8;
    state.stepoverPct = Math.min(state.stepoverPct, 15);
  } else if (op == 'surface_3d') {
    state.stepoverPct = Math.min(state.stepoverPct, 15);
  }
  if (fluteLengthMm && fluteLengthMm > 0) {
    state.stepdown = Math.min(state.stepdown, fluteLengthMm * (op == 'adaptive' ? 0.9 : 1.0));
  }
}

function computePhysics(
    profile: MachineCuttingProfile,
    resolved: ResolvedMaterial,
    category: ReferenceToolCategory,
    dia: number,
    flutes: number,
    cutterMaterial: string | undefined,
    fluteLengthMm: number | undefined,
    op: string,
): FeedsSpeedsResult {
  const maxRpm = profile.maxRpm > 0 ? profile.maxRpm : DEFAULT_MAX_RPM;
  const minRpm = Math.min(profile.minRpm && profile.minRpm > 0 ? profile.minRpm : DEFAULT_MIN_RPM, maxRpm);
  const maxFeed = profile.maxFeedMmPerMin > 0 ? profile.maxFeedMmPerMin : DEFAULT_MAX_FEED_MM_PER_MIN;
  const powerW = profile.spindlePowerW > 0 ? profile.spindlePowerW : DEFAULT_SPINDLE_POWER_W;
  const rig = rigidityFactors(profile.rigidity);
  const mat = resolved.template;
  const cat = CATEGORY_PHYSICS[category];
  const cf = cutterFactor(cutterMaterial);

  const vc = mat.vcMPerMin * cat.vcMul * cf.vc * resolved.customScale.rpm;
  const rawRpm = (1000 * vc) / (Math.PI * dia);

  // Chip load scales via diameter power law (D / 6.35)^0.65, clamped so tiny tools don't snap
  // and large tools don't overload, then adjusted by rigidity while staying above rubbing threshold.
  const diaScale = clamp((dia / REF_DIA_MM) ** 0.65, 0.25, 2.2);
  const feedOverRpmScale = resolved.customScale.feed / Math.max(0.05, resolved.customScale.rpm);
  const minRubbingFz = Math.max(0.005, 0.002 * dia);
  const fz = Math.max(minRubbingFz, mat.fzRefMm * diaScale * cat.fzMul * cf.fz * rig.fz * feedOverRpmScale);

  const clampedInitRpm = clamp(Math.max(100, roundTo(rawRpm, 50)), minRpm, maxRpm);
  const feedsOnlyInZ = category == 'drill' || op == 'drill' || op == 'spot_drill' || op == 'ream';

  const state = {
    rpm: clampedInitRpm,
    feed: clampedInitRpm * flutes * fz,
    stepdown: cat.baseStepdown(dia, mat) * (category == 'drill' ? (0.65 + 0.35 * rig.ap) : rig.ap) * resolved.customScale.doc,
    stepoverPct: feedsOnlyInZ ? 100 : clamp(cat.baseStepoverPct(mat) * rig.ae, 5, 90),
  };

  applyOpModifiers(op, dia, fluteLengthMm, state);

  const spindleRpm = clamp(Math.max(100, roundTo(state.rpm, 50)), minRpm, maxRpm);
  // If contour/finish bumped RPM above init, keep feed consistent (already modified in applyOpModifiers)
  let feed = clamp(state.feed, 10, maxFeed);
  let stepdown = Math.max(0.1, state.stepdown);
  const stepoverPct = feedsOnlyInZ ? 100 : clamp(Math.round(state.stepoverPct), 1, 100);
  const plungeRatio = category == 'drill' ? 1 : cat.plungePct / 100;

  // Spindle Power MRR cap: P_cut [W] = (ap [mm] * ae [mm] * F [mm/min] * Kc [N/mm²]) / 60000 <= 0.75 * spindlePowerW
  const powerBudgetW = USABLE_SPINDLE_POWER_FRACTION * powerW;
  if (feedsOnlyInZ) {
    const drillFeed = category == 'drill' ? feed : Math.max(10, feed * plungeRatio);
    const drillAreaMm2 = (Math.PI * dia * dia) / 4;
    const pCutW = (drillAreaMm2 * drillFeed * mat.kcNPerMm2) / 60e3;
    if (pCutW > powerBudgetW && pCutW > 0) {
      feed = Math.max(10, drillFeed * (powerBudgetW / pCutW));
    } else {
      feed = drillFeed;
    }
  } else {
    const aeMm = op == 'slot' ? dia : dia * (stepoverPct / 100);
    const pCutW = (stepdown * aeMm * feed * mat.kcNPerMm2) / 60e3;
    if (pCutW > powerBudgetW && pCutW > 0) {
      const minSafeAp = Math.max(0.1, Math.min(stepdown, 0.05 * dia, 0.5));
      stepdown = Math.max(minSafeAp, stepdown * (powerBudgetW / pCutW));
      const pAfterAp = (stepdown * aeMm * feed * mat.kcNPerMm2) / 60e3;
      if (pAfterAp > powerBudgetW && pAfterAp > 0) {
        feed = Math.max(10, feed * (powerBudgetW / pAfterAp));
      }
    }
  }

  const cutFeed = clamp(Math.max(10, roundTo(feed, 10)), 10, maxFeed);
  const plungeFeedMmPerMin = feedsOnlyInZ
      ? cutFeed
      : clamp(Math.max(10, roundTo(cutFeed * plungeRatio, 10)), 10, cutFeed);
  const stepdownMm = Math.max(0.1, roundDecimals(stepdown, 2));
  const isDrillOp = op == 'drill' || op == 'spot_drill' || category == 'drill';

  return {
    spindleRpm,
    feedMmPerMin: cutFeed,
    plungeFeedMmPerMin,
    stepdownMm,
    stepoverPct,
    ...(isDrillOp ? {peckDepthMm: stepdownMm} : {}),
    category,
    matchedMaterial: resolved.label,
    interpolated: false,
    sourceRefDiametersMm: [],
  };
}

/**
 * Computes a fresh override cut purely from the physics engine for the given machine profile,
 * workpiece material, and tool specification (ignoring existing overrides).
 */
export function autoComputeCut(
    profile: MachineCuttingProfile,
    materialName: string | undefined,
    toolSpec?: AutoComputeCutSpec,
    id = 'cut-1',
): ReferenceCut {
  const category = toolSpec?.category ?? categoryForTool(toolSpec?.type, toolSpec?.opType);
  const defaults = defaultToolSpecForCategory(category);
  const diameterMm = toolSpec?.diameterMm && toolSpec.diameterMm > 0 ? toolSpec.diameterMm : defaults.diameterMm;
  const flutes = toolSpec?.flutes && toolSpec.flutes >= 1 ? Math.round(toolSpec.flutes) : defaults.flutes;
  const cutterMaterial = toolSpec?.cutterMaterial && toolSpec.cutterMaterial.trim()
      ? toolSpec.cutterMaterial.trim()
      : defaults.cutterMaterial;
  const resolved = resolveMaterial(profile, materialName);
  const res = computePhysics(
      profile,
      resolved,
      category,
      diameterMm,
      flutes,
      cutterMaterial,
      toolSpec?.fluteLengthMm,
      (toolSpec?.opType ?? '').trim().toLowerCase(),
  );
  const plungePct = defaultPlungePct(category);
  return {
    id,
    category,
    diameterMm,
    flutes,
    cutterMaterial,
    spindleRpm: res.spindleRpm,
    feedMmPerMin: res.feedMmPerMin,
    plungePct,
    stepdownMm: res.stepdownMm,
    stepoverPct: res.stepoverPct,
  };
}

/** Plunge feed / feed of a reference cut: its plunge %, or 1 for a drill (its feed is its Z feed). */
function refPlungeRatio(ref: ReferenceCut): number {
  return ref.category == 'drill' ? 1 : clamp(ref.plungePct, 1, 100) / 100;
}

function refInvariants(ref: ReferenceCut) {
  const vc = (Math.PI * ref.diameterMm * ref.spindleRpm) / 1000;
  const fz = ref.feedMmPerMin / Math.max(1, ref.spindleRpm * ref.flutes);
  const plungeRatio = refPlungeRatio(ref);
  const docRatio = ref.stepdownMm / Math.max(0.1, ref.diameterMm);
  const cf = cutterFactor(ref.cutterMaterial);
  return {vc, fz, plungeRatio, docRatio, stepoverPct: ref.stepoverPct, cf};
}

/**
 * Builds the effective reference cuts for a category when a material has at least one override in
 * that category: each machine-wide tool set entry (`effectiveToolSet`, the displayed default rows)
 * uses the matching user override (by `presetId`, or a legacy cut matching same category + the
 * effective diameter within 0.05 mm) or its live `autoComputeCut`, plus any additional custom
 * overrides in that category ([R271]).
 */
function buildEffectiveCategoryCuts(
    profile: MachineCuttingProfile,
    materialName: string,
    category: ReferenceToolCategory,
    categoryOverrides: readonly ReferenceCut[],
): ReferenceCut[] {
  const effective: ReferenceCut[] = [...categoryOverrides];
  for (const preset of effectiveToolSet(profile)) {
    if (preset.category != category) continue;
    const overridden = categoryOverrides.some(
        c => c.presetId == preset.id || Math.abs(c.diameterMm - preset.diameterMm) <= 0.05,
    );
    if (!overridden) {
      effective.push(autoComputeCut(profile, materialName, preset, preset.id));
    }
  }
  return effective;
}

/**
 * Computes feeds, speeds, stepdown and stepover for any tool & operation ([R271]):
 * - If the matched material has no override cuts in the tool's category, computes directly via
 *   the machine physics engine (`interpolated: false`).
 * - If the matched material has at least one override cut in the tool's category, builds the
 *   effective table (overridden presets + live auto-computed un-overridden presets + custom
 *   overrides), interpolates in log-diameter space, scales by flutes/cutter/op, and clamps to
 *   machine limits.
 */
export function suggestFeedsSpeeds(profile: MachineCuttingProfile, req: FeedsSpeedsRequest): FeedsSpeedsResult {
  const category = categoryForTool(req.tool.type, req.opType);
  const defaults = defaultToolSpecForCategory(category);
  const dia = req.tool.diameterMm && req.tool.diameterMm > 0 ? req.tool.diameterMm : defaults.diameterMm;
  const flutes = req.tool.flutes && req.tool.flutes >= 1 ? req.tool.flutes : defaults.flutes;
  const toolCf = req.tool.material ? cutterFactor(req.tool.material) : undefined;
  const op = (req.opType ?? '').trim().toLowerCase();
  const maxRpm = profile.maxRpm > 0 ? profile.maxRpm : DEFAULT_MAX_RPM;
  const minRpm = Math.min(profile.minRpm && profile.minRpm > 0 ? profile.minRpm : DEFAULT_MIN_RPM, maxRpm);
  const maxFeed = profile.maxFeedMmPerMin > 0 ? profile.maxFeedMmPerMin : DEFAULT_MAX_FEED_MM_PER_MIN;

  const resolved = resolveMaterial(profile, req.materialName);

  // Override precedence: combine matching category overrides with live auto default presets for WYSIWYG consistency
  const categoryOverrides = resolved.directPreset
      ? resolved.directPreset.cuts.filter(c => c.category == category)
      : [];

  if (categoryOverrides.length == 0) {
    return computePhysics(
        profile,
        resolved,
        category,
        dia,
        flutes,
        req.tool.material ?? defaults.cutterMaterial,
        req.tool.fluteLengthMm,
        op,
    );
  }

  const pool = buildEffectiveCategoryCuts(profile, resolved.directPreset!.name, category, categoryOverrides);
  const sorted = [...pool].sort((a, b) => a.diameterMm - b.diameterMm);

  let baseRpm: number;
  let baseFeed: number;
  let basePlunge: number;
  let baseStepdown: number;
  let baseStepover: number;
  let interpolated = true;
  let sourceRefDiametersMm: number[];

  const exactRef = sorted.find(c => Math.abs(c.diameterMm - dia) <= 0.01);
  if (exactRef) {
    const refCf = cutterFactor(exactRef.cutterMaterial);
    const vcMul = toolCf ? toolCf.vc / refCf.vc : 1;
    const fzMul = toolCf ? toolCf.fz / refCf.fz : 1;
    const sameParams = Math.abs(vcMul - 1) < 1e-4 && Math.abs(fzMul - 1) < 1e-4 && flutes == exactRef.flutes;
    if (sameParams) {
      baseRpm = exactRef.spindleRpm;
      baseFeed = exactRef.feedMmPerMin;
      basePlunge = baseFeed * refPlungeRatio(exactRef);
      baseStepdown = exactRef.stepdownMm;
      baseStepover = exactRef.stepoverPct;
      interpolated = false;
    } else {
      baseRpm = exactRef.spindleRpm * vcMul;
      const rpmRatio = clamp(baseRpm, minRpm, maxRpm) / Math.max(1, exactRef.spindleRpm);
      baseFeed = exactRef.feedMmPerMin * rpmRatio * (flutes / exactRef.flutes) * fzMul;
      basePlunge = baseFeed * refPlungeRatio(exactRef);
      baseStepdown = exactRef.stepdownMm;
      baseStepover = exactRef.stepoverPct;
    }
    sourceRefDiametersMm = [exactRef.diameterMm];
  } else if (sorted.length == 1 || dia < sorted[0].diameterMm || dia > sorted[sorted.length - 1].diameterMm) {
    const ref = dia < sorted[0].diameterMm ? sorted[0] : sorted[sorted.length - 1];
    const inv = refInvariants(ref);
    const vcMul = toolCf ? toolCf.vc / inv.cf.vc : 1;
    const fzMul = toolCf ? toolCf.fz / inv.cf.fz : 1;
    const targetVc = inv.vc * vcMul;
    const rawRpm = (targetVc * 1000) / (Math.PI * dia);
    baseRpm = clamp(rawRpm, minRpm, maxRpm);
    const diaRatio = clamp(dia / ref.diameterMm, 0.35, 2.2);
    const targetFz = inv.fz * diaRatio * fzMul;
    baseFeed = baseRpm * flutes * targetFz;
    basePlunge = baseFeed * inv.plungeRatio;
    baseStepdown = inv.docRatio * dia;
    baseStepover = inv.stepoverPct;
    sourceRefDiametersMm = [ref.diameterMm];
  } else {
    let lo = sorted[0];
    let hi = sorted[sorted.length - 1];
    for (let i = 0; i < sorted.length - 1; i++) {
      if (dia >= sorted[i].diameterMm && dia <= sorted[i + 1].diameterMm) {
        lo = sorted[i];
        hi = sorted[i + 1];
        break;
      }
    }
    const t = Math.log(dia / lo.diameterMm) / Math.log(hi.diameterMm / lo.diameterMm);
    const a = refInvariants(lo);
    const b = refInvariants(hi);
    const vcA = a.vc / a.cf.vc;
    const vcB = b.vc / b.cf.vc;
    const fzA = a.fz / a.cf.fz;
    const fzB = b.fz / b.cf.fz;
    const lerp = (x: number, y: number) => x + (y - x) * t;
    const logLerp = (x: number, y: number) => Math.exp(Math.log(Math.max(1e-6, x)) * (1 - t) + Math.log(Math.max(1e-6, y)) * t);

    const effCf = toolCf ?? {vc: lerp(a.cf.vc, b.cf.vc), fz: lerp(a.cf.fz, b.cf.fz)};
    const targetVc = lerp(vcA, vcB) * effCf.vc;
    baseRpm = clamp((targetVc * 1000) / (Math.PI * dia), minRpm, maxRpm);
    const targetFz = logLerp(fzA, fzB) * effCf.fz;
    baseFeed = baseRpm * flutes * targetFz;
    basePlunge = baseFeed * lerp(a.plungeRatio, b.plungeRatio);
    baseStepdown = lerp(a.docRatio, b.docRatio) * dia;
    baseStepover = lerp(a.stepoverPct, b.stepoverPct);
    sourceRefDiametersMm = [lo.diameterMm, hi.diameterMm];
  }

  // Operation-type refinements
  const feedsOnlyInZ = category == 'drill' || op == 'drill' || op == 'spot_drill' || op == 'ream';
  const modState = {rpm: baseRpm, feed: baseFeed, stepdown: baseStepdown, stepoverPct: baseStepover};
  applyOpModifiers(op, dia, req.tool.fluteLengthMm, modState);
  baseRpm = modState.rpm;
  const feedScaleAfterOp = baseFeed > 0 ? modState.feed / baseFeed : 1;
  baseFeed = modState.feed;
  basePlunge *= feedScaleAfterOp;
  baseStepdown = modState.stepdown;
  baseStepover = modState.stepoverPct;

  const coarse = interpolated || op != '';
  const roundFeed = (v: number) => (coarse ? Math.max(10, roundTo(v, 10)) : Math.round(v));
  const spindleRpm = coarse ? clamp(Math.max(100, roundTo(baseRpm, 50)), minRpm, maxRpm) : clamp(Math.round(baseRpm), minRpm, maxRpm);
  const cutFeed = clamp(roundFeed(baseFeed), 10, maxFeed);
  const plungeFeedMmPerMin = clamp(roundFeed(basePlunge), 10, feedsOnlyInZ ? maxFeed : cutFeed);
  const feedMmPerMin = feedsOnlyInZ ? plungeFeedMmPerMin : cutFeed;
  const stepdownMm = Math.max(0.1, roundDecimals(baseStepdown, 2));
  const stepoverPct = feedsOnlyInZ ? 100 : clamp(Math.round(baseStepover), 1, 100);
  const isDrillOp = op == 'drill' || op == 'spot_drill' || category == 'drill';

  return {
    spindleRpm,
    feedMmPerMin,
    plungeFeedMmPerMin,
    stepdownMm,
    stepoverPct,
    ...(isDrillOp ? {peckDepthMm: stepdownMm} : {}),
    category,
    matchedMaterial: resolved.label,
    interpolated,
    sourceRefDiametersMm,
  };
}
