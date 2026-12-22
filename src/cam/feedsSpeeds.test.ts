import {
  buildMaterialFromTemplate, categoryForTool, defaultMachineCuttingProfile, MATERIAL_TEMPLATES,
  sanitizeMachineProfile, suggestFeedsSpeeds,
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
    expect(exact.plungeFeedMmPerMin).toBe(250);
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
