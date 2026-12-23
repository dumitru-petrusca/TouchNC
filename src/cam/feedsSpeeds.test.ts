import {
  buildMaterialFromTemplate, categoryForTool, defaultMachineCuttingProfile, MATERIAL_TEMPLATES,
  sanitizeMachineProfile, sanitizeReferenceCut, setReferenceCutCategory, suggestFeedsSpeeds,
} from './feedsSpeeds';

describe('feedsSpeeds ([R270], [R271])', () => {
  test('[E231] [R271] exact reference cut returns exact values; intermediate diameter interpolates smoothly and scales by flutes', () => {
    const profile = defaultMachineCuttingProfile();

    // Exact match: 1/4" (6.35mm) 3FL Carbide endmill in Aluminum (6061)
    const exact = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    expect(exact.interpolated).toBe(false);
    expect(exact.matchedMaterial).toBe('Aluminum (6061)');
    expect(exact.spindleRpm).toBe(5000);
    expect(exact.feedMmPerMin).toBe(900);
    // Plunge 28 % of the 900 mm/min feed
    expect(exact.plungeFeedMmPerMin).toBe(252);
    expect(exact.stepdownMm).toBe(4);
    expect(exact.stepoverPct).toBe(40);

    // Legacy material strings ("Aluminum 6061", "6061 aluminum", "Aluminum 7075") resolve cleanly
    const legacy6061 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum 6061',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    expect(legacy6061.matchedMaterial).toBe('Aluminum (6061)');
    expect(legacy6061.spindleRpm).toBe(5000);

    const legacy6061Alt = suggestFeedsSpeeds(profile, {
      materialName: '6061 aluminum',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    expect(legacy6061Alt.matchedMaterial).toBe('Aluminum (6061)');
    expect(legacy6061Alt.spindleRpm).toBe(5000);

    const legacy7075 = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum 7075',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    expect(legacy7075.matchedMaterial).toBe('Aluminum (7075)');
    expect(legacy7075.spindleRpm).toBeLessThan(5000);

    // Intermediate Ø8 mm 2FL Carbide endmill sits between Ø6.35 (5000 RPM) and Ø12.7 (3000 RPM)
    const interp2fl = suggestFeedsSpeeds(profile, {
      materialName: '6061',
      tool: {type: 'FLAT', diameterMm: 8, flutes: 2, material: 'Carbide'},
    });
    const interp3fl = suggestFeedsSpeeds(profile, {
      materialName: '6061',
      tool: {type: 'FLAT', diameterMm: 8, flutes: 3, material: 'Carbide'},
    });
    expect(interp2fl.interpolated).toBe(true);
    expect(interp2fl.sourceRefDiametersMm).toEqual([6.35, 12.7]);
    expect(interp2fl.spindleRpm).toBeGreaterThan(3000);
    expect(interp2fl.spindleRpm).toBeLessThan(5000);
    expect(interp2fl.spindleRpm).toBe(interp3fl.spindleRpm);
    // 2 flutes should be ~2/3 of 3 flutes feed rate
    expect(interp2fl.feedMmPerMin / interp3fl.feedMmPerMin).toBeCloseTo(2 / 3, 1);
  });

  test('[R271] cutter material (HSS vs Carbide), op-type refinements, unconfigured material scaling, and machine clamps', () => {
    const profile = defaultMachineCuttingProfile();
    profile.maxRpm = 6000;

    // HSS runs slower than Carbide for the same tool
    const carbide = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    const hss = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'HSS'},
    });
    expect(hss.spindleRpm).toBeLessThan(carbide.spindleRpm * 0.6);
    expect(hss.feedMmPerMin).toBeLessThan(carbide.feedMmPerMin * 0.5);

    // Adaptive increases stepdown and narrows stepover; slot reduces stepdown and feed
    const pocket = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
      opType: 'pocket',
    });
    const adaptive = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
      opType: 'adaptive',
    });
    const slot = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
      opType: 'slot',
    });
    expect(adaptive.stepdownMm).toBeGreaterThan(pocket.stepdownMm);
    expect(adaptive.stepoverPct).toBeLessThanOrEqual(18);
    expect(slot.stepdownMm).toBeLessThan(pocket.stepdownMm);
    expect(slot.feedMmPerMin).toBeLessThan(pocket.feedMmPerMin);

    // Unconfigured Stainless 304 scales safely down from Aluminum baseline
    const stainless = suggestFeedsSpeeds(profile, {
      materialName: '304 stainless',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 4, material: 'Carbide'},
    });
    expect(stainless.matchedMaterial).toBe('Stainless Steel (304)');
    expect(stainless.spindleRpm).toBeLessThan(carbide.spindleRpm * 0.4);

    // Tiny Ø1.5 mm endmill clamps RPM to machine maxRpm (6000)
    const tiny = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 1.5, flutes: 2, material: 'Carbide'},
    });
    expect(tiny.spindleRpm).toBeLessThanOrEqual(6000);
    expect(tiny.feedMmPerMin).toBeLessThan(carbide.feedMmPerMin);

    // Drill uses drill category and returns peckDepthMm
    const drill = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'DRILL', diameterMm: 5, flutes: 2, material: 'HSS'},
      opType: 'drill',
    });
    expect(drill.category).toBe('drill');
    expect(drill.peckDepthMm).toBeGreaterThan(0);
    expect(drill.feedMmPerMin).toBe(drill.plungeFeedMmPerMin);
  });

  test('[E231] [R271] a drill feeds only in Z: feed = plunge from the drill cut\'s Feed, with or without opType; stepover 100, peck = stepdown', () => {
    const profile = defaultMachineCuttingProfile();
    const drillTool = {type: 'DRILL', diameterMm: 5, flutes: 2, material: 'HSS'};
    const withOp = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: drillTool, opType: 'drill'});
    const noOp = suggestFeedsSpeeds(profile, {materialName: 'Aluminum (6061)', tool: drillTool});
    for (const r of [withOp, noOp]) {
      expect(r.category).toBe('drill');
      expect(r.feedMmPerMin).toBe(180);
      expect(r.plungeFeedMmPerMin).toBe(180);
      expect(r.stepoverPct).toBe(100);
      expect(r.peckDepthMm).toBe(r.stepdownMm);
    }

    // The exact Ø6.35 drill cut returns its Feed as feed and plunge; its Plunge % and Stepover are ignored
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
  });

  test('[E231] [R271] plunge feed comes from each reference cut\'s Plunge % of its feed', () => {
    const profile = defaultMachineCuttingProfile();
    const em14 = profile.materials[0].cuts.find(c => c.id == 'alu-em-14')!;
    em14.plungePct = 50;
    const r = suggestFeedsSpeeds(profile, {
      materialName: 'Aluminum (6061)',
      tool: {type: 'FLAT', diameterMm: 6.35, flutes: 3, material: 'Carbide'},
    });
    expect(r.feedMmPerMin).toBe(900);
    expect(r.plungeFeedMmPerMin).toBe(450);
  });

  test('[E230] [R270] Plunge % storage: defaults, legacy absolute plunge migration, template scaling and category switches', () => {
    // Built-in defaults equal the former absolute plunges (180/600 -> 30 %, 250/900 -> 28 %)
    const def = defaultMachineCuttingProfile();
    const alu = def.materials[0].cuts;
    expect(alu.map(c => c.plungePct)).toEqual([30, 28, 25, 25, 100, 40]);
    expect(def.materials[1].cuts.map(c => c.plungePct)).toEqual([32, 30, 29, 25, 100, 36]);
    expect(alu.every(c => !('plungeFeedMmPerMin' in c))).toBe(true);

    // Legacy cuts with only plungeFeedMmPerMin: pct = round(plunge / feed * 100), clamped to 1..100
    const legacy = (id: string, category: string, feedMmPerMin: number, plungeFeedMmPerMin?: number) => sanitizeReferenceCut({
      id, category, diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide', spindleRpm: 5000, feedMmPerMin,
      ...(plungeFeedMmPerMin != undefined ? {plungeFeedMmPerMin} : {}), stepdownMm: 3, stepoverPct: 40,
    }, id)!;
    expect(legacy('a', 'endmill', 900, 250).plungePct).toBe(28);
    expect(legacy('b', 'endmill', 200, 400).plungePct).toBe(100);
    expect(legacy('c', 'endmill', 5000, 10).plungePct).toBe(1);
    expect(legacy('d', 'endmill', 900).plungePct).toBe(30);
    expect(legacy('e', 'drill', 900).plungePct).toBe(100);
    expect(legacy('f', 'endmill', 900, 250)).not.toHaveProperty('plungeFeedMmPerMin');
    // A legacy drill drilled at its plunge feed: that becomes its Feed
    const legacyDrill = legacy('g', 'drill', 900, 180);
    expect(legacyDrill.feedMmPerMin).toBe(180);
    expect(legacyDrill.plungePct).toBe(100);
    // A stored plungePct wins over a legacy plunge and is rounded to an integer
    expect(sanitizeReferenceCut({...alu[1], plungePct: 33.4, plungeFeedMmPerMin: 800}, 'x')!.plungePct).toBe(33);
    const migrated = sanitizeMachineProfile({version: 1, materials: [{id: 'm', name: 'M', cuts: [
      {id: 'em', category: 'endmill', diameterMm: 6.35, flutes: 3, spindleRpm: 5000, feedMmPerMin: 600, plungeFeedMmPerMin: 180, stepdownMm: 3},
    ]}]});
    expect(migrated.materials[0].cuts[0].plungePct).toBe(30);

    // Templates scale the feed and keep the percentage
    const brass = buildMaterialFromTemplate(MATERIAL_TEMPLATES.find(t => t.id == 'brass-360')!, def.materials, def);
    expect(brass.cuts.map(c => c.plungePct)).toEqual(alu.map(c => c.plungePct));
    expect(brass.cuts[1].feedMmPerMin).toBeLessThan(alu[1].feedMmPerMin);

    // Switching to drill sets Plunge % and Stepover % to 100; leaving drill restores the defaults
    const cut = {...alu[1]};
    setReferenceCutCategory(cut, 'drill');
    expect([cut.category, cut.plungePct, cut.stepoverPct]).toEqual(['drill', 100, 100]);
    setReferenceCutCategory(cut, 'facemill');
    expect([cut.category, cut.plungePct, cut.stepoverPct]).toEqual(['facemill', 30, 65]);
    cut.plungePct = 45;
    setReferenceCutCategory(cut, 'chamfer');
    expect([cut.category, cut.plungePct, cut.stepoverPct]).toEqual(['chamfer', 45, 65]);
    setReferenceCutCategory(cut, 'drill');
    setReferenceCutCategory(cut, 'endmill');
    expect([cut.plungePct, cut.stepoverPct]).toEqual([30, 40]);
  });

  test('[R270] buildMaterialFromTemplate scales baseline cuts and sanitizeMachineProfile validates input', () => {
    const def = defaultMachineCuttingProfile();
    const brassTmpl = MATERIAL_TEMPLATES.find(t => t.id == 'brass-360')!;
    const brass = buildMaterialFromTemplate(brassTmpl, def.materials, def);
    expect(brass.name).toBe('Brass (360)');
    expect(brass.cuts.length).toBe(def.materials[0].cuts.length);
    expect(brass.cuts[0].spindleRpm).toBeLessThan(def.materials[0].cuts[0].spindleRpm);

    expect(categoryForTool('FACE')).toBe('facemill');
    expect(categoryForTool('SPOT_DRILL')).toBe('drill');
    expect(categoryForTool('CHAMFER')).toBe('chamfer');
    expect(categoryForTool('THREAD_MILL')).toBe('thread');
    expect(categoryForTool('BALL')).toBe('endmill');

    const cleaned = sanitizeMachineProfile({version: 1, maxRpm: 5000, materials: [{id: 'm1', name: 'Test', cuts: []}]});
    expect(cleaned.maxRpm).toBe(5000);
    expect(cleaned.materials[0].name).toBe('Test');
    expect(sanitizeMachineProfile(null).materials.length).toBe(2);
  });
});
