import type {ToolParams} from '../machine/tools';

/**
 * Simple, intuitive, reference-cut-based feeds & speeds engine ([R270], [R271]):
 * - Each machine stores a compact table of reference cuts per workpiece material
 *   (e.g. 1/8", 1/4", 1/2" endmill, face mill, drill, chamfer).
 * - Any other tool is interpolated smoothly by diameter (in log-diameter space for surface speed
 *   and chipload), scaled linearly by flute count, adjusted for cutter material (Carbide/Cobalt/HSS)
 *   and operation type (adaptive, slot, contour, drill, woodruff, surface_3d), and clamped to
 *   machine spindle/feed limits.
 * - Each cut stores its plunge as a % of its feed. A drill feeds only in Z: its feed is the down
 *   feed (plunge = feed), stepover does not apply and its stepdown is the peck depth.
 */

export type ReferenceToolCategory = 'endmill' | 'facemill' | 'drill' | 'chamfer' | 'thread';

export const REFERENCE_TOOL_CATEGORIES: { value: ReferenceToolCategory; label: string }[] = [
  {value: 'endmill', label: 'Endmill'},
  {value: 'facemill', label: 'Face mill'},
  {value: 'drill', label: 'Drill'},
  {value: 'chamfer', label: 'Chamfer / V'},
  {value: 'thread', label: 'Thread mill'},
];

export interface ReferenceCut {
  id: string;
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
  /** Relative scaling hints when extrapolating from another material or adding templates. */
  rpmScale?: number;
  feedScale?: number;
  stepdownScale?: number;
  cuts: ReferenceCut[];
}

export interface MachineCuttingProfile {
  version: 1;
  minRpm?: number;
  maxRpm?: number;
  maxFeedMmPerMin?: number;
  materials: MaterialPreset[];
}

export interface MaterialTemplate {
  id: string;
  name: string;
  keywords: string[];
  /** Scale factors relative to Aluminum (6061) baseline. */
  rpmScale: number;
  feedScale: number;
  stepdownScale: number;
}

export const MATERIAL_TEMPLATES: readonly MaterialTemplate[] = [
  {id: 'aluminum-6061', name: 'Aluminum (6061)', keywords: ['6061', 'aluminum', 'aluminium', 'alu'], rpmScale: 1.0, feedScale: 1.0, stepdownScale: 1.0},
  {id: 'aluminum-7075', name: 'Aluminum (7075)', keywords: ['7075'], rpmScale: 0.9, feedScale: 0.9, stepdownScale: 0.85},
  {id: 'mild-steel', name: 'Mild Steel (1018)', keywords: ['1018', 'mild steel', 'a36', 'steel', 'crs', 'hrs'], rpmScale: 0.48, feedScale: 0.34, stepdownScale: 0.38},
  {id: 'alloy-steel', name: 'Alloy Steel (4140)', keywords: ['4140', '4340', 'alloy steel', 'tool steel', 'o1', 'a2', 'd2'], rpmScale: 0.38, feedScale: 0.25, stepdownScale: 0.30},
  {id: 'stainless-304', name: 'Stainless Steel (304)', keywords: ['304', '316', 'stainless', 'ss'], rpmScale: 0.28, feedScale: 0.20, stepdownScale: 0.25},
  {id: 'brass-360', name: 'Brass (360)', keywords: ['brass', '360', 'bronze'], rpmScale: 0.90, feedScale: 0.85, stepdownScale: 0.80},
  {id: 'copper', name: 'Copper', keywords: ['copper', 'c110'], rpmScale: 0.70, feedScale: 0.65, stepdownScale: 0.60},
  {id: 'delrin-acetal', name: 'Delrin / Acetal', keywords: ['delrin', 'acetal', 'pom', 'plastic', 'hdpe', 'acrylic', 'nylon', 'peek'], rpmScale: 1.25, feedScale: 1.35, stepdownScale: 1.25},
  {id: 'hardwood', name: 'Hardwood', keywords: ['wood', 'hardwood', 'walnut', 'maple', 'oak', 'plywood', 'mdf'], rpmScale: 1.40, feedScale: 1.60, stepdownScale: 1.25},
  {id: 'titanium', name: 'Titanium (Grade 5)', keywords: ['titanium', 'ti64', '6al4v'], rpmScale: 0.20, feedScale: 0.16, stepdownScale: 0.22},
];

export interface FeedsSpeedsRequest {
  materialName?: string;
  tool: Partial<ToolParams> & { diameterMm?: number };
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

/** Maps any TouchNC tool type (or opType hint) into one of the 5 reference-cut categories. */
export function categoryForTool(type?: string, opType?: string): ReferenceToolCategory {
  const t = (type ?? '').trim().toUpperCase();
  if (t == 'FACE') return 'facemill';
  if (t == 'DRILL' || t == 'SPOT_DRILL' || t == 'CENTER' || t == 'REAMER') return 'drill';
  if (t == 'CHAMFER' || t == 'V' || t == 'ENGRAVER' || t == 'COUNTER') return 'chamfer';
  if (t == 'THREAD_MILL' || t == 'THREAD_SP' || t == 'THREAD_MP' || t == 'TAP') return 'thread';
  if (!t && opType) {
    const op = opType.trim().toLowerCase();
    if (op == 'drill' || op == 'spot_drill' || op == 'ream') return 'drill';
    if (op == 'chamfer' || op == 'engrave') return 'chamfer';
    if (op == 'thread_mill') return 'thread';
  }
  return 'endmill';
}

/** Plunge % of a new cut, or of a cut switched to `cat`: drills plunge at their feed ([R270]). */
export function defaultPlungePct(cat: ReferenceToolCategory): number {
  return cat == 'drill' ? 100 : 30;
}

/** Stepover % of a cut without one, or of a cut switched from `drill` to `cat` ([R270]). */
export function defaultStepoverPct(cat: ReferenceToolCategory): number {
  return cat == 'facemill' ? 65 : cat == 'drill' ? 100 : 40;
}

/**
 * Changes a reference cut's category ([R270]): a drill feeds only in Z, so switching to `drill` sets
 * plunge and stepover to 100 %; switching from `drill` to another category restores that
 * category's default plunge and stepover.
 */
export function setReferenceCutCategory(cut: ReferenceCut, category: ReferenceToolCategory): void {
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

function defaultFlutesForCategory(cat: ReferenceToolCategory): number {
  switch (cat) {
    case 'facemill': return 4;
    case 'drill': return 2;
    case 'chamfer': return 2;
    case 'thread': return 3;
    default: return 3;
  }
}

function aluminumBaselineCuts(): ReferenceCut[] {
  return [
    {id: 'alu-em-18', category: 'endmill', diameterMm: 3.175, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 6000, feedMmPerMin: 600, plungePct: 30, stepdownMm: 2.5, stepoverPct: 40},
    {id: 'alu-em-14', category: 'endmill', diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 5000, feedMmPerMin: 900, plungePct: 28, stepdownMm: 4.0, stepoverPct: 40},
    {id: 'alu-em-12', category: 'endmill', diameterMm: 12.7, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 3000, feedMmPerMin: 800, plungePct: 25, stepdownMm: 5.0, stepoverPct: 40},
    {id: 'alu-face-50', category: 'facemill', diameterMm: 50, flutes: 4, cutterMaterial: 'Carbide', spindleRpm: 1500, feedMmPerMin: 600, plungePct: 25, stepdownMm: 1.5, stepoverPct: 65},
    {id: 'alu-drill-14', category: 'drill', diameterMm: 6.35, flutes: 2, cutterMaterial: 'HSS', spindleRpm: 2500, feedMmPerMin: 180, plungePct: 100, stepdownMm: 3.0, stepoverPct: 100},
    {id: 'alu-ch-14', category: 'chamfer', diameterMm: 6.35, flutes: 2, cutterMaterial: 'Carbide', spindleRpm: 5000, feedMmPerMin: 500, plungePct: 40, stepdownMm: 1.5, stepoverPct: 50},
  ];
}

/** Scales a material's reference cuts by relative RPM/feed/stepdown ratios (clamped to machine limits). */
export function scaleReferenceCuts(
    sourceCuts: readonly ReferenceCut[],
    scales: { rpmScale: number; feedScale: number; stepdownScale: number },
    idPrefix: string,
    limits?: { minRpm?: number; maxRpm?: number; maxFeedMmPerMin?: number },
): ReferenceCut[] {
  const minRpm = limits?.minRpm ?? 100;
  const maxRpm = limits?.maxRpm ?? 24000;
  const maxFeed = limits?.maxFeedMmPerMin ?? 10000;
  // The plunge % of feed carries over unchanged, so the plunge feed scales with the feed.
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

/** Builds a new MaterialPreset from a template (or custom name), scaling cuts from `baseline` when available. */
export function buildMaterialFromTemplate(
    template: Pick<MaterialTemplate, 'name' | 'rpmScale' | 'feedScale' | 'stepdownScale'>,
    existingMaterials: readonly MaterialPreset[],
    limits?: { minRpm?: number; maxRpm?: number; maxFeedMmPerMin?: number },
): MaterialPreset {
  const id = slugifyMaterialId(template.name, existingMaterials.map(m => m.id));
  const baseMat = existingMaterials.find(m => m.cuts.length > 0);
  const baseRpm = baseMat?.rpmScale && baseMat.rpmScale > 0 ? baseMat.rpmScale : 1;
  const baseFeed = baseMat?.feedScale && baseMat.feedScale > 0 ? baseMat.feedScale : 1;
  const baseDoc = baseMat?.stepdownScale && baseMat.stepdownScale > 0 ? baseMat.stepdownScale : 1;
  const sourceCuts = baseMat ? baseMat.cuts : aluminumBaselineCuts();
  const cuts = scaleReferenceCuts(
      sourceCuts,
      {
        rpmScale: template.rpmScale / baseRpm,
        feedScale: template.feedScale / baseFeed,
        stepdownScale: template.stepdownScale / baseDoc,
      },
      id,
      limits,
  );
  return {
    id,
    name: template.name,
    rpmScale: template.rpmScale,
    feedScale: template.feedScale,
    stepdownScale: template.stepdownScale,
    cuts,
  };
}

/** Built-in starter machine profile with Aluminum (6061) and Mild Steel (1018) reference-cut tables. */
export function defaultMachineCuttingProfile(): MachineCuttingProfile {
  const alu: MaterialPreset = {
    id: 'aluminum-6061',
    name: 'Aluminum (6061)',
    rpmScale: 1.0,
    feedScale: 1.0,
    stepdownScale: 1.0,
    cuts: aluminumBaselineCuts(),
  };
  const steel: MaterialPreset = {
    id: 'mild-steel',
    name: 'Mild Steel (1018)',
    rpmScale: 0.48,
    feedScale: 0.34,
    stepdownScale: 0.38,
    cuts: [
      {id: 'stl-em-18', category: 'endmill', diameterMm: 3.175, flutes: 4, cutterMaterial: 'Carbide', spindleRpm: 3500, feedMmPerMin: 220, plungePct: 32, stepdownMm: 1.0, stepoverPct: 35},
      {id: 'stl-em-14', category: 'endmill', diameterMm: 6.35, flutes: 4, cutterMaterial: 'Carbide', spindleRpm: 2500, feedMmPerMin: 300, plungePct: 30, stepdownMm: 1.5, stepoverPct: 35},
      {id: 'stl-em-12', category: 'endmill', diameterMm: 12.7, flutes: 4, cutterMaterial: 'Carbide', spindleRpm: 1400, feedMmPerMin: 280, plungePct: 29, stepdownMm: 2.0, stepoverPct: 35},
      {id: 'stl-face-50', category: 'facemill', diameterMm: 50, flutes: 4, cutterMaterial: 'Carbide', spindleRpm: 700, feedMmPerMin: 240, plungePct: 25, stepdownMm: 0.8, stepoverPct: 65},
      {id: 'stl-drill-14', category: 'drill', diameterMm: 6.35, flutes: 2, cutterMaterial: 'HSS', spindleRpm: 1100, feedMmPerMin: 75, plungePct: 100, stepdownMm: 2.0, stepoverPct: 100},
      {id: 'stl-ch-14', category: 'chamfer', diameterMm: 6.35, flutes: 2, cutterMaterial: 'Carbide', spindleRpm: 2500, feedMmPerMin: 220, plungePct: 36, stepdownMm: 1.0, stepoverPct: 50},
    ],
  };
  return {
    version: 1,
    minRpm: 300,
    maxRpm: 8000,
    maxFeedMmPerMin: 2500,
    materials: [alu, steel],
  };
}

export function sanitizeReferenceCut(raw: unknown, fallbackId: string): ReferenceCut | undefined {
  if (!raw || typeof raw != 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const validCats = new Set<ReferenceToolCategory>(['endmill', 'facemill', 'drill', 'chamfer', 'thread']);
  const category = validCats.has(r.category as ReferenceToolCategory) ? (r.category as ReferenceToolCategory) : 'endmill';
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
  return {
    id,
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
  const minRpm = pos(r.minRpm, 100000) ?? def.minRpm;
  const maxRpm = pos(r.maxRpm, 100000) ?? def.maxRpm;
  const maxFeedMmPerMin = pos(r.maxFeedMmPerMin, 100000) ?? def.maxFeedMmPerMin;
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
    minRpm: minRpm && maxRpm && minRpm > maxRpm ? maxRpm : minRpm,
    maxRpm,
    maxFeedMmPerMin,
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

/** Finds the best matching MaterialPreset in `profile` (plus optional relative scaling if unconfigured). */
export function resolveMaterialPreset(
    profile: MachineCuttingProfile,
    materialName?: string,
): { preset: MaterialPreset; label: string; scale: { rpm: number; feed: number; doc: number } } {
  const materials = profile.materials.length > 0 ? profile.materials : defaultMachineCuttingProfile().materials;
  const q = (materialName ?? '').trim().toLowerCase();
  if (!q) {
    return {preset: materials[0], label: materials[0].name, scale: {rpm: 1, feed: 1, doc: 1}};
  }
  // 1. Exact ID or name match
  const exact = materials.find(m => m.id.toLowerCase() == q || m.name.toLowerCase() == q);
  if (exact) return {preset: exact, label: exact.name, scale: {rpm: 1, feed: 1, doc: 1}};
  // 2. Substring match on configured material names (e.g. "6061" -> "Aluminum (6061)")
  const sub = materials.find(m => m.name.toLowerCase().includes(q) || q.includes(m.name.toLowerCase()));
  if (sub) return {preset: sub, label: sub.name, scale: {rpm: 1, feed: 1, doc: 1}};
  // 3. Template keyword match -> check if a configured material matches the same template
  const tmpl = matchMaterialTemplate(q);
  if (tmpl) {
    const byTmpl = materials.find(m => matchMaterialTemplate(m.name)?.id == tmpl.id);
    if (byTmpl) return {preset: byTmpl, label: byTmpl.name, scale: {rpm: 1, feed: 1, doc: 1}};
    // Scale from the first material with cuts using template ratios
    const base = materials.find(m => m.cuts.length > 0) ?? materials[0];
    const baseTmpl = matchMaterialTemplate(base.name);
    const bRpm = base.rpmScale ?? baseTmpl?.rpmScale ?? 1;
    const bFeed = base.feedScale ?? baseTmpl?.feedScale ?? 1;
    const bDoc = base.stepdownScale ?? baseTmpl?.stepdownScale ?? 1;
    return {
      preset: base,
      label: tmpl.name,
      scale: {
        rpm: tmpl.rpmScale / bRpm,
        feed: tmpl.feedScale / bFeed,
        doc: tmpl.stepdownScale / bDoc,
      },
    };
  }
  return {preset: materials[0], label: materials[0].name, scale: {rpm: 1, feed: 1, doc: 1}};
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
 * Computes feeds, speeds, stepdown and stepover for any tool & operation by interpolating the
 * machine profile's reference cuts for the selected workpiece material ([R271]).
 */
export function suggestFeedsSpeeds(profile: MachineCuttingProfile, req: FeedsSpeedsRequest): FeedsSpeedsResult {
  const category = categoryForTool(req.tool.type, req.opType);
  const dia = req.tool.diameterMm && req.tool.diameterMm > 0 ? req.tool.diameterMm : 6.35;
  const flutes = req.tool.flutes && req.tool.flutes >= 1 ? req.tool.flutes : defaultFlutesForCategory(category);
  const toolCf = req.tool.material ? cutterFactor(req.tool.material) : undefined;
  const op = (req.opType ?? '').trim().toLowerCase();
  const minRpm = profile.minRpm ?? 100;
  const maxRpm = profile.maxRpm ?? 24000;
  const maxFeed = profile.maxFeedMmPerMin ?? 10000;

  const {preset, label, scale} = resolveMaterialPreset(profile, req.materialName);

  // Pick reference cuts in this category; fall back to another material's category (scaled), then endmills.
  let pool = preset.cuts.filter(c => c.category == category);
  let extraScale = scale;
  if (pool.length == 0) {
    const other = profile.materials.find(m => m.cuts.some(c => c.category == category));
    if (other) {
      pool = other.cuts.filter(c => c.category == category);
      const pTmpl = matchMaterialTemplate(preset.name);
      const oTmpl = matchMaterialTemplate(other.name);
      const pR = preset.rpmScale ?? pTmpl?.rpmScale ?? 1;
      const pF = preset.feedScale ?? pTmpl?.feedScale ?? 1;
      const pD = preset.stepdownScale ?? pTmpl?.stepdownScale ?? 1;
      const oR = other.rpmScale ?? oTmpl?.rpmScale ?? 1;
      const oF = other.feedScale ?? oTmpl?.feedScale ?? 1;
      const oD = other.stepdownScale ?? oTmpl?.stepdownScale ?? 1;
      extraScale = {
        rpm: scale.rpm * (pR / oR),
        feed: scale.feed * (pF / oF),
        doc: scale.doc * (pD / oD),
      };
    }
  }
  if (pool.length == 0) {
    pool = preset.cuts.filter(c => c.category == 'endmill');
  }
  if (pool.length == 0) {
    pool = defaultMachineCuttingProfile().materials[0].cuts.filter(c => c.category == category);
    if (pool.length == 0) pool = defaultMachineCuttingProfile().materials[0].cuts.filter(c => c.category == 'endmill');
  }

  const sorted = [...pool].sort((a, b) => a.diameterMm - b.diameterMm);

  let baseRpm: number;
  let baseFeed: number;
  let basePlunge: number;
  let baseStepdown: number;
  let baseStepover: number;
  let interpolated = true;
  let sourceRefDiametersMm: number[];

  // Exact diameter match in pool
  const exactRef = sorted.find(c => Math.abs(c.diameterMm - dia) <= 0.01);
  if (exactRef) {
    const refCf = cutterFactor(exactRef.cutterMaterial);
    const vcMul = toolCf ? toolCf.vc / refCf.vc : 1;
    const fzMul = toolCf ? toolCf.fz / refCf.fz : 1;
    const sameParams = Math.abs(extraScale.rpm - 1) < 1e-4 && Math.abs(extraScale.feed - 1) < 1e-4
        && Math.abs(extraScale.doc - 1) < 1e-4 && Math.abs(vcMul - 1) < 1e-4 && Math.abs(fzMul - 1) < 1e-4
        && flutes == exactRef.flutes;
    if (sameParams) {
      baseRpm = exactRef.spindleRpm;
      baseFeed = exactRef.feedMmPerMin;
      basePlunge = baseFeed * refPlungeRatio(exactRef);
      baseStepdown = exactRef.stepdownMm;
      baseStepover = exactRef.stepoverPct;
      interpolated = false;
    } else {
      baseRpm = exactRef.spindleRpm * extraScale.rpm * vcMul;
      const rpmRatio = clamp(baseRpm, minRpm, maxRpm) / Math.max(1, exactRef.spindleRpm);
      baseFeed = exactRef.feedMmPerMin * rpmRatio * (flutes / exactRef.flutes) * fzMul * (extraScale.feed / Math.max(0.05, extraScale.rpm));
      basePlunge = baseFeed * refPlungeRatio(exactRef);
      baseStepdown = exactRef.stepdownMm * extraScale.doc;
      baseStepover = exactRef.stepoverPct;
    }
    sourceRefDiametersMm = [exactRef.diameterMm];
  } else if (sorted.length == 1 || dia < sorted[0].diameterMm || dia > sorted[sorted.length - 1].diameterMm) {
    // Extrapolate smoothly from the nearest boundary reference cut
    const ref = dia < sorted[0].diameterMm ? sorted[0] : sorted[sorted.length - 1];
    const inv = refInvariants(ref);
    const vcMul = toolCf ? toolCf.vc / inv.cf.vc : 1;
    const fzMul = toolCf ? toolCf.fz / inv.cf.fz : 1;
    const targetVc = inv.vc * extraScale.rpm * vcMul;
    const rawRpm = (targetVc * 1000) / (Math.PI * dia);
    baseRpm = clamp(rawRpm, minRpm, maxRpm);
    // Scale chipload smoothly with diameter ratio (clamped so tiny/huge tools stay safe)
    const diaRatio = clamp(dia / ref.diameterMm, 0.35, 2.2);
    const feedOverRpmScale = extraScale.feed / Math.max(0.05, extraScale.rpm);
    const targetFz = inv.fz * diaRatio * fzMul * feedOverRpmScale;
    baseFeed = baseRpm * flutes * targetFz;
    basePlunge = baseFeed * inv.plungeRatio;
    baseStepdown = inv.docRatio * dia * extraScale.doc;
    baseStepover = inv.stepoverPct;
    sourceRefDiametersMm = [ref.diameterMm];
  } else {
    // Bracket between lo and hi in log-diameter space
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
    // Normalize each reference to Carbide-equivalent invariants before blending, then apply tool cutter material
    const vcA = a.vc / a.cf.vc;
    const vcB = b.vc / b.cf.vc;
    const fzA = a.fz / a.cf.fz;
    const fzB = b.fz / b.cf.fz;
    const lerp = (x: number, y: number) => x + (y - x) * t;
    const logLerp = (x: number, y: number) => Math.exp(Math.log(Math.max(1e-6, x)) * (1 - t) + Math.log(Math.max(1e-6, y)) * t);

    const effCf = toolCf ?? {vc: lerp(a.cf.vc, b.cf.vc), fz: lerp(a.cf.fz, b.cf.fz)};
    const targetVc = lerp(vcA, vcB) * effCf.vc * extraScale.rpm;
    baseRpm = clamp((targetVc * 1000) / (Math.PI * dia), minRpm, maxRpm);
    const feedOverRpmScale = extraScale.feed / Math.max(0.05, extraScale.rpm);
    const targetFz = logLerp(fzA, fzB) * effCf.fz * feedOverRpmScale;
    baseFeed = baseRpm * flutes * targetFz;
    basePlunge = baseFeed * lerp(a.plungeRatio, b.plungeRatio);
    baseStepdown = lerp(a.docRatio, b.docRatio) * dia * extraScale.doc;
    baseStepover = lerp(a.stepoverPct, b.stepoverPct);
    sourceRefDiametersMm = [lo.diameterMm, hi.diameterMm];
  }

  // Operation-type refinements (only when an explicit opType is requested)
  const isWoodruff = (req.tool.type ?? '').trim().toUpperCase() == 'WOODRUFF';
  // A drill feeds only in Z (any drill-category tool, or a drilling op with another tool).
  const feedsOnlyInZ = category == 'drill' || op == 'drill' || op == 'spot_drill' || op == 'ream';
  if (op == 'adaptive') {
    baseStepdown = Math.min(baseStepdown * 1.5, dia * 2);
    baseStepover = Math.min(baseStepover, 18);
    baseFeed *= 1.2;
  } else if (op == 'slot') {
    baseStepdown *= 0.75;
    baseFeed *= 0.85;
  } else if (op == 'contour') {
    baseRpm *= 1.08;
    baseFeed *= 0.9;
    baseStepdown *= 1.2;
  } else if (op == 'surface_3d') {
    baseStepover = Math.min(baseStepover, 15);
  }
  if (isWoodruff) {
    baseFeed *= 0.7;
    if (req.tool.fluteLengthMm && req.tool.fluteLengthMm > 0) {
      baseStepdown = Math.min(baseStepdown, req.tool.fluteLengthMm);
    }
  }

  // Clamp stepdown to cutter flute length if specified
  if (req.tool.fluteLengthMm && req.tool.fluteLengthMm > 0) {
    baseStepdown = Math.min(baseStepdown, req.tool.fluteLengthMm * (op == 'adaptive' ? 0.9 : 1.0));
  }

  const coarse = interpolated || op != '';
  const roundFeed = (v: number) => (coarse ? Math.max(10, roundTo(v, 10)) : Math.round(v));
  const spindleRpm = coarse ? clamp(Math.max(100, roundTo(baseRpm, 50)), minRpm, maxRpm) : clamp(Math.round(baseRpm), minRpm, maxRpm);
  const cutFeed = clamp(roundFeed(baseFeed), 10, maxFeed);
  // A drill's feed is its plunge (Z) feed: the drill cuts' feed (plunge ratio 1), or another tool's plunge.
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
    matchedMaterial: label,
    interpolated,
    sourceRefDiametersMm,
  };
}
