import {
  autoComputeCut, buildMaterialFromTemplate, categoryForTool, DEFAULT_TOOL_PRESETS,
  defaultMachineCuttingProfile, MachineCuttingProfile, MATERIAL_TEMPLATES,
  REFERENCE_TOOL_CATEGORIES, ReferenceCut, sanitizeMachineProfile, sanitizeReferenceCut,
  setReferenceCutCategory, suggestFeedsSpeeds, effectiveToolSet, setToolSetEntry, withToolCategory,
  toolGeometrySuitsCategory,
} from './feedsSpeeds';

function profileWithAluOverrides(): MachineCuttingProfile {
  const p = defaultMachineCuttingProfile();
  p.maxRpm = 8000;
  p.maxFeedMmPerMin = 2500;
  p.materials[0].cuts = [
    {id: 'alu-em-18', category: 'endmill', diameterMm: 3.175, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 6000, feedMmPerMin: 600, plungePct: 30, stepdownMm: 2.5, stepoverPct: 40},
    {id: 'alu-em-14', category: 'endmill', diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 5000, feedMmPerMin: 900, plungePct: 28, stepdownMm: 4.0, stepoverPct: 40},
    {id: 'alu-em-12', category: 'endmill', diameterMm: 12.7, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 3000, feedMmPerMin: 800, plungePct: 25, stepdownMm: 5.0, stepoverPct: 40},
    {id: 'alu-drill-14', category: 'drill', diameterMm: 6.35, flutes: 2, cutterMaterial: 'HSS', spindleRpm: 2500, feedMmPerMin: 180, plungePct: 100, stepdownMm: 3.0, stepoverPct: 100},
  ];
  return p;
}

describe('feedsSpeeds ([R270], [R271])', () => {
  test('[E231] [R271] automatic physics engine produces realistic values across materials with empty overrides', () => {
    const profile = defaultMachineCuttingProfile();
    expect([profile.rigidity, profile.spindlePowerW, profile.maxRpm, profile.maxFeedMmPerMin]).toEqual([5, 1500, 6000, 2000]);
    expect(profile.materials.every(m => m.cuts.length == 0)).toBe(true);

    const endmill14 = {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'};
    const al6061 = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: endmill14});
    const steel1018 = suggestFeedsSpeeds(profile, {materialName: 'Mild Steel (1018)', tool: endmill14});
    const stainless = suggestFeedsSpeeds(profile, {materialName: '304 stainless', tool: endmill14});
    const brass = suggestFeedsSpeeds(profile, {materialName: 'Brass (360)', tool: endmill14});
    const delrin = suggestFeedsSpeeds(profile, {materialName: 'Delrin / Acetal', tool: endmill14});

    for (const r of [al6061, steel1018, stainless, brass, delrin]) {
      expect(r.interpolated).toBe(false);
      expect(r.sourceRefDiametersMm).toEqual([]);
      expect(r.spindleRpm).toBeGreaterThanOrEqual(500);
      expect(r.spindleRpm).toBeLessThanOrEqual(profile.maxRpm);
      expect(r.feedMmPerMin).toBeGreaterThan(0);
      expect(r.feedMmPerMin).toBeLessThanOrEqual(profile.maxFeedMmPerMin);
      expect(r.plungeFeedMmPerMin).toBeLessThan(r.feedMmPerMin);
      expect(r.stepdownMm).toBeGreaterThan(0);
    }

    // Material ordering: Delrin >= Al 6061 > Brass >= Mild Steel > Stainless 304
    expect(al6061.matchedMaterial).toBe('Aluminum (6061)');
    expect(steel1018.matchedMaterial).toBe('Mild Steel (1018)');
    expect(stainless.matchedMaterial).toBe('Stainless Steel (304)');
    expect(brass.matchedMaterial).toBe('Brass (360)');
    expect(delrin.matchedMaterial).toBe('Delrin / Acetal');

    expect(al6061.spindleRpm).toBeGreaterThan(steel1018.spindleRpm);
    expect(steel1018.spindleRpm).toBe(2500);
    expect(steel1018.spindleRpm).toBeGreaterThan(stainless.spindleRpm);
    expect(brass.spindleRpm).toBeGreaterThan(steel1018.spindleRpm);
    expect(delrin.feedMmPerMin).toBeGreaterThan(al6061.feedMmPerMin);
    expect(al6061.feedMmPerMin).toBeGreaterThan(steel1018.feedMmPerMin);
    expect(steel1018.feedMmPerMin).toBeGreaterThan(stainless.feedMmPerMin);
    expect(al6061.stepdownMm).toBeGreaterThan(steel1018.stepdownMm);
    expect(steel1018.stepdownMm).toBeGreaterThan(stainless.stepdownMm);

    // Legacy material strings resolve cleanly
    expect(suggestFeedsSpeeds(profile, {materialName: 'Aluminum 6061', tool: endmill14}).matchedMaterial).toBe('Aluminum (6061)');
    expect(suggestFeedsSpeeds(profile, {materialName: '6061 aluminum', tool: endmill14}).matchedMaterial).toBe('Aluminum (6061)');
    const al7075 = suggestFeedsSpeeds(profile, {materialName: 'Aluminum 7075', tool: endmill14});
    expect(al7075.matchedMaterial).toBe('Aluminum (7075)');
    expect(al7075.spindleRpm).toBeLessThan(al6061.spindleRpm);
  });

  test('[E231] [R271] rigidity (1 vs 5 vs 10) scales stepdown, stepover, and chip load smoothly', () => {
    const tool = {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'};
    const p1 = {...defaultMachineCuttingProfile(), rigidity: 1, spindlePowerW: 5000, maxFeedMmPerMin: 5000};
    const p5 = {...defaultMachineCuttingProfile(), rigidity: 5, spindlePowerW: 5000, maxFeedMmPerMin: 5000};
    const p10 = {...defaultMachineCuttingProfile(), rigidity: 10, spindlePowerW: 5000, maxFeedMmPerMin: 5000};

    const r1 = suggestFeedsSpeeds(p1, {materialName: 'Aluminum (6061)', tool});
    const r5 = suggestFeedsSpeeds(p5, {materialName: 'Aluminum (6061)', tool});
    const r10 = suggestFeedsSpeeds(p10, {materialName: 'Aluminum (6061)', tool});

    // RPM depends on Vc and diameter, not rigidity
    expect(r1.spindleRpm).toBe(r5.spindleRpm);
    expect(r5.spindleRpm).toBe(r10.spindleRpm);
    // Stepdown, stepover, and feed increase strictly with rigidity
    expect(r1.stepdownMm).toBeLessThan(r5.stepdownMm);
    expect(r5.stepdownMm).toBeLessThan(r10.stepdownMm);
    expect(r1.stepoverPct).toBeLessThan(r5.stepoverPct);
    expect(r5.stepoverPct).toBeLessThan(r10.stepoverPct);
    expect(r1.feedMmPerMin).toBeLessThan(r5.feedMmPerMin);
    expect(r5.feedMmPerMin).toBeLessThan(r10.feedMmPerMin);
    // Rigidity 1 is ~0.35x stepdown of rigidity 5; rigidity 10 is ~1.8x
    expect(r1.stepdownMm / r5.stepdownMm).toBeCloseTo(0.35, 1);
    expect(r10.stepdownMm / r5.stepdownMm).toBeCloseTo(1.8, 1);
  });

  test('[E231] [R271] spindle power caps MRR (stepdown first, then feed) on large cutters', () => {
    const face50 = {type: 'FACE', diameterMm: 50, flutes: 4, material: 'Carbide'};
    const lowPower = {...defaultMachineCuttingProfile(), rigidity: 6, spindlePowerW: 1000};
    const highPower = {...defaultMachineCuttingProfile(), rigidity: 6, spindlePowerW: 5000};

    const rLow = suggestFeedsSpeeds(lowPower, {materialName: 'Aluminum (6061)', tool: face50});
    const rHigh = suggestFeedsSpeeds(highPower, {materialName: 'Aluminum (6061)', tool: face50});

    expect(rLow.category).toBe('facemill');
    expect(rLow.stepdownMm).toBeLessThan(rHigh.stepdownMm);
    // Verify resulting cutting power stays within ~75% of 1000 W (allowing rounding slack)
    const aeMm = 50 * (rLow.stepoverPct / 100);
    const pCutLow = (rLow.stepdownMm * aeMm * rLow.feedMmPerMin * 800) / 60e3;
    expect(pCutLow).toBeLessThanOrEqual(800);

    // Very low spindle power (200 W) also reduces feed once stepdown hits safe minimum
    const tinyPower = {...defaultMachineCuttingProfile(), rigidity: 8, spindlePowerW: 200};
    const rTiny = suggestFeedsSpeeds(tinyPower, {materialName: 'Mild Steel (1018)', tool: face50});
    expect(rTiny.stepdownMm).toBeLessThan(rHigh.stepdownMm);
    expect(rTiny.feedMmPerMin).toBeLessThanOrEqual(rLow.feedMmPerMin);
  });

  test('[R271] tool categories (endmill, facemill, drill, chamfer, woodruff, thread), cutter materials, op modifiers, and clamps', () => {
    const profile = defaultMachineCuttingProfile();

    // Category mapping including Woodruff / Keyseat / T_SLOT and opType === 'woodruff'
    expect(REFERENCE_TOOL_CATEGORIES.some(c => c.value == 'woodruff' && c.label == 'Woodruff')).toBe(true);
    expect(categoryForTool('FACE')).toBe('facemill');
    expect(categoryForTool('SPOT_DRILL')).toBe('drill');
    expect(categoryForTool('CHAMFER')).toBe('chamfer');
    expect(categoryForTool('WOODRUFF')).toBe('woodruff');
    expect(categoryForTool('KEYSEAT')).toBe('woodruff');
    expect(categoryForTool('T_SLOT')).toBe('woodruff');
    expect(categoryForTool(undefined, 'woodruff')).toBe('woodruff');
    expect(categoryForTool('THREAD_MILL')).toBe('thread');
    expect(categoryForTool('BALL')).toBe('endmill');

    // Woodruff runs gentler than an equivalent diameter endmill
    const em12 = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 12, flutes: 4, material: 'Carbide'}});
    const woodruff12 = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'WOODRUFF', diameterMm: 12, flutes: 4, material: 'Carbide', fluteLengthMm: 3}});
    expect(woodruff12.category).toBe('woodruff');
    expect(woodruff12.spindleRpm).toBeLessThan(em12.spindleRpm);
    expect(woodruff12.feedMmPerMin).toBeLessThan(em12.feedMmPerMin);
    expect(woodruff12.stepoverPct).toBeLessThan(em12.stepoverPct);
    expect(woodruff12.stepdownMm).toBeLessThanOrEqual(3);

    // Chamfer and Thread mill compute cleanly
    const chamfer = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'CHAMFER', diameterMm: 6.35, flutes: 2, material: 'Carbide'}});
    const thread = suggestFeedsSpeeds(profile, {materialName: 'Mild Steel (1018)', tool: {type: 'THREAD_MILL', diameterMm: 6, flutes: 3, material: 'Carbide'}});
    expect(chamfer.category).toBe('chamfer');
    expect(thread.category).toBe('thread');
    expect(chamfer.spindleRpm).toBeGreaterThan(0);
    expect(thread.feedMmPerMin).toBeGreaterThan(0);

    // HSS vs Cobalt vs Carbide
    const carbide = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'}});
    const cobalt = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Cobalt'}});
    const hss = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'HSS'}});
    expect(cobalt.spindleRpm).toBeLessThan(carbide.spindleRpm);
    expect(hss.spindleRpm).toBeLessThan(cobalt.spindleRpm);
    expect(hss.feedMmPerMin).toBeLessThan(carbide.feedMmPerMin * 0.5);

    // Op-type modifiers: adaptive, slot, contour, finish, surface_3d
    const pocket = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'}, opType: 'pocket'});
    const adaptive = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'}, opType: 'adaptive'});
    const slot = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'}, opType: 'slot'});
    const finish = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'}, opType: 'finish'});
    expect(adaptive.stepdownMm).toBeGreaterThan(pocket.stepdownMm);
    expect(adaptive.stepoverPct).toBeLessThanOrEqual(18);
    expect(slot.stepdownMm).toBeLessThan(pocket.stepdownMm);
    expect(slot.feedMmPerMin).toBeLessThan(pocket.feedMmPerMin);
    expect(finish.stepoverPct).toBeLessThanOrEqual(15);
    expect(finish.feedMmPerMin).toBeLessThan(pocket.feedMmPerMin);

    // Tiny Ø1.5 mm endmill clamps RPM to maxRpm (6000) and lowers feed safely
    const tiny = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'FLAT', diameterMm: 1.5, flutes: 2, material: 'Carbide'}});
    expect(tiny.spindleRpm).toBe(6000);
    expect(tiny.feedMmPerMin).toBeLessThan(carbide.feedMmPerMin);

    // Drill physics: feed = plunge, stepover = 100, peckDepthMm = stepdownMm (with or without opType)
    const drillNoOp = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'DRILL', diameterMm: 6.35, flutes: 2, material: 'HSS'}});
    const drillWithOp = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'DRILL', diameterMm: 6.35, flutes: 2, material: 'HSS'}, opType: 'drill'});
    expect(drillNoOp).toEqual(drillWithOp);
    expect(drillNoOp.category).toBe('drill');
    expect(drillNoOp.feedMmPerMin).toBe(drillNoOp.plungeFeedMmPerMin);
    expect(drillNoOp.stepoverPct).toBe(100);
    expect(drillNoOp.peckDepthMm).toBe(drillNoOp.stepdownMm);
  });

  test('[E231] [R271] override precedence: matching material & category overrides take precedence and interpolate; non-overridden categories use physics', () => {
    const profile = profileWithAluOverrides();

    // Exact match: 1/4" (6.35mm) 3FL Carbide endmill in Aluminum (6061)
    const exact = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    expect(exact.interpolated).toBe(false);
    expect(exact.sourceRefDiametersMm).toEqual([6.35]);
    expect(exact.spindleRpm).toBe(5000);
    expect(exact.feedMmPerMin).toBe(900);
    expect(exact.plungeFeedMmPerMin).toBe(252);
    expect(exact.stepdownMm).toBe(4);
    expect(exact.stepoverPct).toBe(40);

    // Intermediate Ø8 mm 2FL Carbide endmill interpolates between Ø6.35 override (5000) and live Ø9.525 preset
    const interp2fl = suggestFeedsSpeeds(profile, {
      materialName: '6061',
      tool: {type: 'FLAT', diameterMm: 8, flutes: 2, material: 'Carbide'},
    });
    const interp3fl = suggestFeedsSpeeds(profile, {
      materialName: '6061',
      tool: {type: 'FLAT', diameterMm: 8, flutes: 3, material: 'Carbide'},
    });
    expect(interp2fl.interpolated).toBe(true);
    expect(interp2fl.sourceRefDiametersMm).toEqual([6.35, 9.525]);
    expect(interp2fl.spindleRpm).toBeGreaterThan(3000);
    expect(interp2fl.spindleRpm).toBeLessThan(5000);
    expect(interp2fl.spindleRpm).toBe(interp3fl.spindleRpm);
    expect(interp2fl.feedMmPerMin / interp3fl.feedMmPerMin).toBeCloseTo(2 / 3, 1);

    // Non-overridden category (Woodruff) on the same material falls back to physics, not endmill overrides
    const woodruff = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'WOODRUFF', diameterMm: 12, flutes: 6, material: 'Carbide'},
    });
    expect(woodruff.category).toBe('woodruff');
    expect(woodruff.interpolated).toBe(false);
    expect(woodruff.sourceRefDiametersMm).toEqual([]);

    // Non-overridden material (Mild Steel) uses physics, not Aluminum overrides
    const steel = suggestFeedsSpeeds(profile, {
      materialName: 'Mild Steel (1018)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 4, material: 'Carbide'},
    });
    expect(steel.interpolated).toBe(false);
    expect(steel.sourceRefDiametersMm).toEqual([]);
    expect(steel.spindleRpm).toBe(2500);

    // Override drill cut: Feed is Z feed, Plunge % and Stepover are ignored
    const drillCut = profile.materials[0].cuts.find(c => c.category == 'drill')!;
    drillCut.feedMmPerMin = 150;
    drillCut.plungePct = 10;
    drillCut.stepoverPct = 40;
    const exactDrill = {type: 'DRILL', diameterMm: 6.35, flutes: 2, material: 'HSS'};
    for (const opType of [undefined, 'drill']) {
      const r = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: exactDrill, opType});
      expect(r.feedMmPerMin).toBe(150);
      expect(r.plungeFeedMmPerMin).toBe(150);
      expect(r.stepoverPct).toBe(100);
      expect(r.peckDepthMm).toBe(3);
    }

    // A non-drill tool on a drilling op plunges at its own plunge feed (28 % of 900 -> 250)
    const flatDrilling = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
      opType: 'drill',
    });
    expect(flatDrilling.feedMmPerMin).toBe(250);
    expect(flatDrilling.plungeFeedMmPerMin).toBe(250);

    // Plunge % edit on override cut flows directly to plungeFeedMmPerMin
    const em14 = profile.materials[0].cuts.find(c => c.id == 'alu-em-14')!;
    em14.plungePct = 50;
    const r50 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    expect(r50.plungeFeedMmPerMin).toBe(450);
  });

  test('[E231] [R271] WYSIWYG effective table: overriding 12.7 mm endmill preserves auto 3.175/6.35 mm rows; overriding Woodruff applies to woodruff ops', () => {
    expect(DEFAULT_TOOL_PRESETS.map(p => p.id)).toEqual([
      'endmill-1-8', 'endmill-1-4', 'endmill-3-8', 'endmill-1-2',
      'facemill-50', 'drill-1-8', 'drill-1-4', 'chamfer-1-4', 'woodruff-1-2', 'thread-6',
    ]);

    const profile = defaultMachineCuttingProfile();
    const auto18 = autoComputeCut(profile, 'Aluminum (6061)', DEFAULT_TOOL_PRESETS[0]);
    const auto14 = autoComputeCut(profile, 'Aluminum (6061)', DEFAULT_TOOL_PRESETS[1]);
    const auto38 = autoComputeCut(profile, 'Aluminum (6061)', DEFAULT_TOOL_PRESETS[2]);

    // Override ONLY the 12.7 mm endmill preset
    profile.materials[0].cuts = [{
      id: 'cut-1',
      presetId: 'endmill-1-2',
      category: 'endmill',
      diameterMm: 12.7,
      flutes: 3,
      cutterMaterial: 'Carbide',
      spindleRpm: 2200,
      feedMmPerMin: 550,
      plungePct: 25,
      stepdownMm: 2.0,
      stepoverPct: 30,
    }];

    // 12.7 mm uses the user's override exactly
    const res12 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 12.7, flutes: 3, material: 'Carbide'},
    });
    expect(res12.interpolated).toBe(false);
    expect(res12.spindleRpm).toBe(2200);
    expect(res12.feedMmPerMin).toBe(550);
    expect(res12.stepdownMm).toBe(2.0);
    expect(res12.stepoverPct).toBe(30);

    // 3.175 mm and 6.35 mm still match their exact displayed Auto physics rows
    const res18 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 3.175, flutes: 3, material: 'Carbide'},
    });
    expect(res18.interpolated).toBe(false);
    expect(res18.spindleRpm).toBe(auto18.spindleRpm);
    expect(res18.feedMmPerMin).toBe(auto18.feedMmPerMin);
    expect(res18.stepdownMm).toBe(auto18.stepdownMm);
    expect(res18.stepoverPct).toBe(auto18.stepoverPct);

    const res14 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    expect(res14.interpolated).toBe(false);
    expect(res14.spindleRpm).toBe(auto14.spindleRpm);
    expect(res14.feedMmPerMin).toBe(auto14.feedMmPerMin);
    expect(res14.stepdownMm).toBe(auto14.stepdownMm);
    expect(res14.stepoverPct).toBe(auto14.stepoverPct);

    // Intermediate 11 mm interpolates between live auto 9.525 mm and overridden 12.7 mm
    const res11 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 11, flutes: 3, material: 'Carbide'},
    });
    expect(res11.interpolated).toBe(true);
    expect(res11.sourceRefDiametersMm).toEqual([9.525, 12.7]);
    expect(res11.spindleRpm).toBeGreaterThan(2200);
    expect(res11.spindleRpm).toBeLessThan(auto38.spindleRpm);

    // Overriding the single Woodruff preset applies to woodruff ops cleanly
    profile.materials[0].cuts.push({
      id: 'cut-2',
      presetId: 'woodruff-1-2',
      category: 'woodruff',
      diameterMm: 12.7,
      flutes: 4,
      cutterMaterial: 'Carbide',
      spindleRpm: 1800,
      feedMmPerMin: 240,
      plungePct: 25,
      stepdownMm: 1.5,
      stepoverPct: 20,
    });
    const wrExact = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'WOODRUFF', diameterMm: 12.7, flutes: 4, material: 'Carbide'},
      opType: 'woodruff',
    });
    expect(wrExact.spindleRpm).toBe(1800);
    expect(wrExact.feedMmPerMin).toBe(240);
    expect(wrExact.stepdownMm).toBe(1.5);
    expect(wrExact.stepoverPct).toBe(20);

    const wrOther = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'WOODRUFF', diameterMm: 16, flutes: 4, material: 'Carbide'},
      opType: 'woodruff',
    });
    expect(wrOther.sourceRefDiametersMm).toEqual([12.7]);
    expect(wrOther.spindleRpm).toBeLessThan(1800);
    expect(wrOther.stepoverPct).toBe(20);
  });

  test('[E230] [R270] autoComputeCut pre-fills new overrides and setReferenceCutCategory refreshes defaults per category', () => {
    const profile = defaultMachineCuttingProfile();

    const em = autoComputeCut(profile, 'Aluminum (6061)', {category: 'endmill'}, 'cut-1');
    expect(em.id).toBe('cut-1');
    expect(em.category).toBe('endmill');
    expect(em.diameterMm).toBe(6.35);
    expect(em.flutes).toBe(3);
    expect(em.cutterMaterial).toBe('Carbide');
    expect(em.spindleRpm).toBeGreaterThan(4000);
    expect(em.feedMmPerMin).toBeGreaterThan(500);
    expect(em.plungePct).toBe(30);

    // Switching category with profile refreshes diameter, flutes, cutter, and physics-computed numbers
    const cut: ReferenceCut = {...em};
    setReferenceCutCategory(cut, 'woodruff', profile, 'Aluminum (6061)');
    expect(cut.category).toBe('woodruff');
    expect(cut.diameterMm).toBe(12);
    expect(cut.flutes).toBe(6);
    expect(cut.spindleRpm).toBeLessThan(em.spindleRpm);
    expect(cut.stepoverPct).toBe(25);

    setReferenceCutCategory(cut, 'drill', profile, 'Mild Steel (1018)');
    expect(cut.category).toBe('drill');
    expect(cut.diameterMm).toBe(6.35);
    expect(cut.flutes).toBe(2);
    expect(cut.cutterMaterial).toBe('HSS');
    expect(cut.plungePct).toBe(100);
    expect(cut.stepoverPct).toBe(100);
    expect(cut.spindleRpm).toBeLessThan(1500);

    // 2-arg setReferenceCutCategory still updates drill / non-drill plunge & stepover cleanly
    const simple: ReferenceCut = {...em};
    setReferenceCutCategory(simple, 'drill');
    expect([simple.category, simple.plungePct, simple.stepoverPct]).toEqual(['drill', 100, 100]);
    setReferenceCutCategory(simple, 'facemill');
    expect([simple.category, simple.plungePct, simple.stepoverPct]).toEqual(['facemill', 22, 65]);
  });

  test('[E230] [R270] buildMaterialFromTemplate starts with empty cuts; sanitizeMachineProfile preserves legacy overrides and normalizes defaults', () => {
    const def = defaultMachineCuttingProfile();
    const brassTmpl = MATERIAL_TEMPLATES.find(t => t.id == 'brass-360')!;
    const brass = buildMaterialFromTemplate(brassTmpl, def.materials, def);
    expect(brass.name).toBe('Brass (360)');
    expect(brass.cuts).toEqual([]);

    // Legacy cuts with only plungeFeedMmPerMin migrate cleanly
    const legacy = (id: string, category: string, feedMmPerMin: number, plungeFeedMmPerMin?: number) => sanitizeReferenceCut({
      id, category, diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 5000, feedMmPerMin,
      ...(plungeFeedMmPerMin != undefined ? {plungeFeedMmPerMin} : {}), stepdownMm: 3, stepoverPct: 40,
    }, id)!;
    expect(legacy('a', 'endmill', 900, 250).plungePct).toBe(28);
    expect(legacy('b', 'endmill', 200, 400).plungePct).toBe(100);
    expect(legacy('c', 'endmill', 5000, 10).plungePct).toBe(1);
    expect(legacy('d', 'endmill', 900).plungePct).toBe(30);
    expect(legacy('e', 'drill', 900).plungePct).toBe(100);
    expect(legacy('w', 'woodruff', 400).category).toBe('woodruff');
    const legacyDrill = legacy('g', 'drill', 900, 180);
    expect(legacyDrill.feedMmPerMin).toBe(180);
    expect(legacyDrill.plungePct).toBe(100);

    // Legacy profile without rigidity/spindlePowerW/maxRpm/maxFeed normalizes missing fields and preserves cuts & presetId
    const migrated = sanitizeMachineProfile({
      version: 1,
      maxRpm: 5000,
      materials: [{
        id: 'm1',
        name: 'Aluminum 6061',
        cuts: [{
          id: 'em', presetId: 'endmill-1-4', category: 'endmill', diameterMm: 6.35, flutes: 3,
          spindleRpm: 5000, feedMmPerMin: 600, plungeFeedMmPerMin: 180, stepdownMm: 3,
        }],
      }],
    });
    expect(migrated.rigidity).toBe(5);
    expect(migrated.spindlePowerW).toBe(1500);
    expect(migrated.maxRpm).toBe(5000);
    expect(migrated.maxFeedMmPerMin).toBe(2000);
    expect(migrated.materials[0].name).toBe('Aluminum (6061)');
    expect(migrated.materials[0].cuts).toHaveLength(1);
    expect(migrated.materials[0].cuts[0].presetId).toBe('endmill-1-4');
    expect(migrated.materials[0].cuts[0].plungePct).toBe(30);

    // Blank/invalid presetId is omitted cleanly
    const noPreset = sanitizeReferenceCut({
      id: 'x', presetId: '   ', category: 'endmill', diameterMm: 6.35, flutes: 3,
      cutterMaterial: 'Carbide', spindleRpm: 5000, feedMmPerMin: 600, plungePct: 30, stepdownMm: 3, stepoverPct: 40,
    }, 'x')!;
    expect(noPreset.presetId).toBeUndefined();

    // Null/invalid falls back to defaults
    const fallback = sanitizeMachineProfile(null);
    expect([fallback.rigidity, fallback.spindlePowerW, fallback.maxRpm, fallback.maxFeedMmPerMin]).toEqual([5, 1500, 6000, 2000]);
    expect(fallback.materials).toHaveLength(2);
    expect(fallback.materials.every(m => m.cuts.length == 0)).toBe(true);
    expect(fallback.toolSet).toBeUndefined();
  });

  test('[E230] [R270] machine-wide tool set: effectiveToolSet merges edits, setToolSetEntry drops defaults, sanitize clamps/drops and stays backward compatible', () => {
    const profile = defaultMachineCuttingProfile();
    expect(profile.toolSet).toBeUndefined();
    expect(effectiveToolSet(profile)).toEqual(DEFAULT_TOOL_PRESETS.map(p => ({...p})));

    setToolSetEntry(profile, 'endmill-1-4', {category: 'endmill', diameterMm: 6, flutes: 2, cutterMaterial: 'HSS'});
    setToolSetEntry(profile, 'unknown-tool', {category: 'endmill', diameterMm: 6, flutes: 2, cutterMaterial: 'HSS'});
    expect(profile.toolSet).toEqual([{presetId: 'endmill-1-4', category: 'endmill', diameterMm: 6, flutes: 2, cutterMaterial: 'HSS'}]);
    const eff = effectiveToolSet(profile);
    expect(eff.map(p => p.id)).toEqual(DEFAULT_TOOL_PRESETS.map(p => p.id));
    expect(eff[1]).toEqual({id: 'endmill-1-4', category: 'endmill', diameterMm: 6, flutes: 2, cutterMaterial: 'HSS'});
    expect(eff[0]).toEqual(DEFAULT_TOOL_PRESETS[0]);

    // Setting a row back to its built-in definition removes the edit
    setToolSetEntry(profile, 'endmill-1-4', DEFAULT_TOOL_PRESETS[1]);
    expect(profile.toolSet).toBeUndefined();

    // Sanitize: unknown/duplicate ids dropped, invalid values fall back to the preset or clamp, unchanged entries omitted
    const s = sanitizeMachineProfile({
      version: 1,
      toolSet: [
        {presetId: 'thread-6', category: 'bogus', diameterMm: -1, flutes: 99.4, cutterMaterial: '  Cobalt  '},
        {presetId: 'nope', category: 'endmill', diameterMm: 5, flutes: 2, cutterMaterial: 'HSS'},
        {presetId: 'endmill-1-8', category: 'drill', diameterMm: 9999, flutes: 0, cutterMaterial: ''},
        {presetId: 'endmill-1-8', category: 'endmill', diameterMm: 4, flutes: 4, cutterMaterial: 'HSS'},
        {presetId: 'facemill-50', category: 'facemill', diameterMm: 50, flutes: 4, cutterMaterial: 'Carbide'},
        'junk',
      ],
      materials: [{id: 'a', name: 'Aluminum (6061)', cuts: []}],
    });
    expect(s.toolSet).toEqual([
      {presetId: 'endmill-1-8', category: 'drill', diameterMm: 500, flutes: 3, cutterMaterial: 'Carbide'},
      {presetId: 'thread-6', category: 'thread', diameterMm: 6, flutes: 32, cutterMaterial: 'Cobalt'},
    ]);
    expect(sanitizeMachineProfile({version: 1, toolSet: 'x'}).toolSet).toBeUndefined();
  });

  test('[E230] [R270] withToolCategory keeps suitable geometry and applies category defaults otherwise', () => {
    const em = {category: 'endmill' as const, diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide'};
    expect(withToolCategory(em, 'drill')).toEqual({...em, category: 'drill'});
    expect(withToolCategory(em, 'chamfer')).toEqual({...em, category: 'chamfer'});
    expect(withToolCategory(em, 'facemill')).toEqual({category: 'facemill', diameterMm: 50, flutes: 4, cutterMaterial: 'Carbide'});
    const face = {category: 'facemill' as const, diameterMm: 50, flutes: 4, cutterMaterial: 'Carbide'};
    expect(withToolCategory(face, 'endmill')).toEqual({category: 'endmill', diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide'});
    expect(withToolCategory({...em, diameterMm: 3.175}, 'woodruff')).toEqual({category: 'woodruff', diameterMm: 12, flutes: 6, cutterMaterial: 'Carbide'});
    expect(toolGeometrySuitsCategory('drill', 6.35, 5)).toBe(false);
  });

  test('[E231] [R271] interpolation uses the edited machine-wide tool set (WYSIWYG with the displayed Auto rows)', () => {
    const profile = defaultMachineCuttingProfile();
    // Edit the 3/8" endmill row to a 10 mm 2FL HSS endmill and override only the 1/2" row
    setToolSetEntry(profile, 'endmill-3-8', {category: 'endmill', diameterMm: 10, flutes: 2, cutterMaterial: 'HSS'});
    const edited = effectiveToolSet(profile)[2];
    const autoEdited = autoComputeCut(profile, 'Aluminum (6061)', edited);
    profile.materials[0].cuts = [{
      id: 'cut-1', presetId: 'endmill-1-2', category: 'endmill', diameterMm: 12.7, flutes: 3,
      cutterMaterial: 'Carbide', spindleRpm: 2200, feedMmPerMin: 550, plungePct: 25, stepdownMm: 2, stepoverPct: 30,
    }];
    // Exact edited tool returns its displayed Auto row values
    const res10 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 10, flutes: 2, material: 'HSS'},
    });
    expect(res10.interpolated).toBe(false);
    expect(res10.spindleRpm).toBe(autoEdited.spindleRpm);
    expect(res10.feedMmPerMin).toBe(autoEdited.feedMmPerMin);
    expect(res10.stepdownMm).toBe(autoEdited.stepdownMm);
    // 11 mm interpolates between the edited 10 mm row and the overridden 12.7 mm row (not 9.525 mm)
    const res11 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 11, flutes: 3, material: 'Carbide'},
    });
    expect(res11.sourceRefDiametersMm).toEqual([10, 12.7]);

    // A row switched to another category joins that category's table
    setToolSetEntry(profile, 'endmill-1-8', {category: 'drill', diameterMm: 5, flutes: 2, cutterMaterial: 'Carbide'});
    profile.materials[0].cuts.push({
      id: 'cut-2', presetId: 'drill-1-4', category: 'drill', diameterMm: 6.35, flutes: 2,
      cutterMaterial: 'HSS', spindleRpm: 1500, feedMmPerMin: 150, plungePct: 100, stepdownMm: 3, stepoverPct: 100,
    });
    const dr = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: {type: 'DRILL', diameterMm: 5.5, flutes: 2}});
    expect(dr.sourceRefDiametersMm).toEqual([5, 6.35]);

    // Legacy diameter-matched cut (no presetId) matches the effective diameter of the edited row
    profile.materials[0].cuts = [{
      id: 'legacy', category: 'endmill', diameterMm: 10.02, flutes: 2,
      cutterMaterial: 'HSS', spindleRpm: 3000, feedMmPerMin: 400, plungePct: 30, stepdownMm: 2, stepoverPct: 30,
    }];
    const leg = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 9.8, flutes: 2, material: 'HSS'},
    });
    expect(leg.sourceRefDiametersMm).toEqual([6.35, 10.02]);
  });
});
