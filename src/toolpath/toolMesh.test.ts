import * as THREE from 'three';
import {buildToolAssembly, colletNoseParams, disposeToolGroup, nutSlotParams, toolAssemblyKey} from './toolMesh';
import {setToolHolderFallback, Tool} from './gcodeModel';
import {
  FLANGE_SPECS, getDefaultHolder, HOLDER_FLANGES, holderMaxDiameter, holderRadiusAt, holderTotalHeight, LEGACY_FLANGE_SEGMENTS, splitFlange,
  withFlange,
} from '../machine/toolHolders';

function groupBounds(obj: THREE.Object3D): THREE.Box3 {
  const box = new THREE.Box3();
  obj.updateMatrixWorld(true);
  obj.traverse(child => {
    if (child instanceof THREE.Mesh) {
      child.geometry.computeBoundingBox();
      if (child.geometry.boundingBox) {
        box.union(child.geometry.boundingBox);
      }
    }
  });
  return box;
}

function meshBox(mesh: THREE.Mesh): THREE.Box3 {
  mesh.geometry.computeBoundingBox();
  return mesh.geometry.boundingBox!;
}

function maxRadius(obj: THREE.Object3D): number {
  let maxR = 0;
  obj.traverse(child => {
    if (child instanceof THREE.Mesh) {
      const pos = child.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        maxR = Math.max(maxR, Math.hypot(pos.getX(i), pos.getY(i)));
      }
    }
  });
  return maxR;
}

afterEach(() => {
  setToolHolderFallback(undefined);
});

describe('toolMesh ([R261])', () => {
  test('[R261] tool without a holder builds a single translucent purple cutter mesh (unchanged)', () => {
    const tool: Tool = {diameter: 6.35, shape: 'flat', angle: 90, source: 'comment', fluteLength: 19};
    const group = buildToolAssembly(tool, 20);
    expect(group.children).toHaveLength(1);
    const cutter = group.children[0] as THREE.Mesh;
    expect(cutter.name).toBe('cutter');
    const mat = cutter.material as THREE.MeshStandardMaterial;
    expect(mat.transparent).toBe(true);
    expect(mat.opacity).toBeCloseTo(0.3, 3);
    expect(mat.color.getHex()).toBe(0xd400d4);
    const b = meshBox(cutter);
    expect(b.min.z).toBeCloseTo(0, 4);
    expect(b.max.z).toBeCloseTo(19, 4);
    expect(b.max.x).toBeCloseTo(3.175, 3);
    disposeToolGroup(group);
    expect(group.children).toHaveLength(0);
  });

  test('[R261] ER32 collet holder builds cutter, brushed-steel shank, and revolved nut/dark/steel segments with exact bounds', () => {
    const er32 = getDefaultHolder('er32')!;
    const stickout = 28;
    const tool: Tool = {
      number: 1,
      diameter: 10,
      fluteLength: 20,
      shankDiameter: 10,
      shape: 'flat',
      angle: 90,
      source: 'comment',
      stickout,
      holder: er32.segments,
    };

    const group = buildToolAssembly(tool);
    // cutter + shank + 4 ER32 segments + 1 slotted nut spanner band
    expect(group.children.length).toBeGreaterThanOrEqual(6);

    const cutter = group.getObjectByName('cutter') as THREE.Mesh;
    const shank = group.getObjectByName('shank') as THREE.Mesh;
    const nutCore = group.getObjectByName('holder-seg-0') as THREE.Mesh;
    const nutSlots = group.getObjectByName('holder-seg-0-nut-slots') as THREE.Mesh;
    const relief = group.getObjectByName('holder-seg-1') as THREE.Mesh;
    const taper = group.getObjectByName('holder-seg-2') as THREE.Mesh;
    const body = group.getObjectByName('holder-seg-3') as THREE.Mesh;

    expect(cutter).toBeDefined();
    expect(shank).toBeDefined();
    expect(nutCore).toBeDefined();
    expect(nutSlots).toBeDefined();
    expect(relief).toBeDefined();
    expect(taper).toBeDefined();
    expect(body).toBeDefined();

    // Flutes 0..20, shank 20..28, holder 28..(28 + totalHeight)
    expect(meshBox(cutter).min.z).toBeCloseTo(0, 4);
    expect(meshBox(cutter).max.z).toBeCloseTo(20, 4);
    expect(meshBox(shank).min.z).toBeCloseTo(20, 4);
    expect(meshBox(shank).max.z).toBeCloseTo(stickout, 4);
    expect(meshBox(shank).max.x).toBeCloseTo(5, 3);

    // Ø50 × 22.5 mm nut: slotted part from the nose face up 19 mm, then a solid ring to the nut top
    expect(er32.segments[0]).toEqual({heightMm: 22.5, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'nut'});
    expect(meshBox(nutCore).min.z).toBeCloseTo(stickout, 4);
    expect(meshBox(nutCore).max.z).toBeCloseTo(stickout + 22.5, 4);
    expect(meshBox(nutSlots).min.z).toBeCloseTo(stickout, 4);
    expect(meshBox(nutSlots).max.z).toBeCloseTo(stickout + 19, 4);
    expect(maxRadius(nutSlots)).toBeCloseTo(25, 3);

    // Distinct realistic materials per finish
    expect((nutCore.material as THREE.MeshPhongMaterial).color.getHex()).toBe(0x090b0d);
    expect((relief.material as THREE.MeshPhongMaterial).color.getHex()).toBe(0x3a424d);
    expect((body.material as THREE.MeshPhongMaterial).color.getHex()).toBe(0xb8c2cc);

    // Overall assembly Z range and max diameter match stickout + holder exactly
    const total = groupBounds(group);
    const expectedTop = stickout + holderTotalHeight(er32.segments);
    const expectedR = holderMaxDiameter(er32.segments) / 2;
    expect(total.min.z).toBeCloseTo(0, 4);
    expect(total.max.z).toBeCloseTo(expectedTop, 3);
    expect(maxRadius(group)).toBeCloseTo(expectedR, 2);

    // All vertex positions and normals are finite
    group.traverse(child => {
      if (child instanceof THREE.Mesh) {
        const pos = child.geometry.getAttribute('position') as THREE.BufferAttribute;
        const norm = child.geometry.getAttribute('normal') as THREE.BufferAttribute;
        for (let i = 0; i < pos.count; i++) {
          expect(Number.isFinite(pos.getX(i))).toBe(true);
          expect(Number.isFinite(pos.getY(i))).toBe(true);
          expect(Number.isFinite(pos.getZ(i))).toBe(true);
          expect(Number.isFinite(norm.getX(i))).toBe(true);
          expect(Number.isFinite(norm.getY(i))).toBe(true);
          expect(Number.isFinite(norm.getZ(i))).toBe(true);
        }
      }
    });

    // [R287] CAT40 V-flange: two 180°-opposed drive slots (walls at x = ±8.05), floors at +25 / -22.7
    const flangeMesh = group.getObjectByName('holder-flange') as THREE.Mesh;
    expect(flangeMesh).toBeDefined();
    const fPos = flangeMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    let hasPosDogFloor = false;
    let hasNegDogFloor = false;
    let hasOuterRimAtDogAxis = false;
    for (let i = 0; i < fPos.count; i++) {
      const x = fPos.getX(i), y = fPos.getY(i);
      if (Math.abs(y - 25) < 0.05 && Math.abs(x) <= 8.1) hasPosDogFloor = true;
      if (Math.abs(y + 22.7) < 0.05 && Math.abs(x) <= 8.1) hasNegDogFloor = true;
      if (Math.abs(x) < 1 && Math.abs(y) > 30) hasOuterRimAtDogAxis = true;
    }
    expect(hasPosDogFloor).toBe(true);
    expect(hasNegDogFloor).toBe(true);
    expect(hasOuterRimAtDogAxis).toBe(false);

    disposeToolGroup(group);
  });

  test('[E259] [R287] [R261] every flange type renders its V-groove and 180°-opposed drive slots; only CAT has the slot-floor orientation notch', () => {
    const body = splitFlange(getDefaultHolder('er16')!.segments).body;
    const bodyH = holderTotalHeight(body);
    for (const f of HOLDER_FLANGES) {
      const spec = FLANGE_SPECS[f];
      const segments = withFlange(body, f);
      const stickout = 25;
      const group = buildToolAssembly({
        number: 1, diameter: 6, fluteLength: 12, shankDiameter: 6, shape: 'flat', angle: 90,
        source: 'comment', stickout, holder: segments,
      });
      const box = groupBounds(group);
      expect(box.max.z).toBeCloseTo(stickout + holderTotalHeight(segments), 3);
      expect(-box.min.x).toBeCloseTo(holderMaxDiameter(segments) / 2, 3);
      const zTool = stickout + bodyH, zBack = zTool + spec.flangeThicknessMm;
      const flange = group.getObjectByName('holder-flange') as THREE.Mesh;
      const fb = meshBox(flange);
      expect(fb.min.z).toBeCloseTo(zTool, 3);
      expect(fb.max.z).toBeCloseTo(zBack, 3);
      const pos = flange.geometry.getAttribute('position') as THREE.BufferAttribute;
      const [floorPos, floorNeg] = spec.driveSlotFloorsMm;
      let posFloor = false, negFloor = false, rimNotch = false, slotNearToolFace = false;
      let minR = Infinity;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
        if (Math.abs(y - floorPos) < 0.01 && Math.abs(x) <= 8.06) posFloor = true;
        if (Math.abs(y + floorNeg) < 0.01 && Math.abs(x) <= 8.06) negFloor = true;
        // The old (wrong) CAT model cut a rim notch at +X, 90° from the slots
        const rim = holderRadiusAt(segments, z - stickout)!;
        if (Math.abs(y) <= 3.01 && x > 0 && Math.hypot(x, y) < rim - 0.6) rimNotch = true;
        if (Math.abs(y + floorNeg) < 0.01 && Math.abs(x) <= 8.06 && z < zTool + 1) slotNearToolFace = true;
        // Revolved V-groove bottom (away from the slots)
        if (Math.abs(x) > 10) minR = Math.min(minR, Math.hypot(x, y));
      }
      expect([f, posFloor, negFloor, rimNotch]).toEqual([f, true, true, false]);
      expect(minR).toBeCloseTo(spec.grooveBottomDiameterMm / 2, 2);
      // CAT slots run through the flange; BT slots stop l5 from the spindle-side face
      expect([f, slotNearToolFace]).toEqual([f, spec.driveSlotLengthMm == undefined]);
      const notch = group.getObjectByName('holder-flange-notch') as THREE.Mesh | undefined;
      expect([f, !!notch]).toEqual([f, !!spec.orientationNotch]);
      if (notch && spec.orientationNotch) {
        // Ø9.52 × 0.4 mm spot-face in the +Y (shallower) slot floor: same angle as that slot, centred in the flange
        const nb = meshBox(notch);
        expect(nb.min.y).toBeCloseTo(floorPos - spec.orientationNotch.depthMm, 3);
        expect(nb.max.y).toBeCloseTo(floorPos, 3);
        expect((nb.min.x + nb.max.x) / 2).toBeCloseTo(0, 3);
        expect(nb.max.x - nb.min.x).toBeCloseTo(spec.orientationNotch.diameterMm, 2);
        expect((nb.min.z + nb.max.z) / 2).toBeCloseTo(zTool + spec.flangeThicknessMm / 2, 3);
        expect(floorPos).toBeGreaterThan(floorNeg);
      }
      // The gauge neck is a plain revolved segment
      expect(group.getObjectByName(`holder-seg-${segments.length - 1}`)).toBeDefined();
      disposeToolGroup(group);
    }
  });

  test('[R287] a holder with a legacy flange stack renders the standard flange at the same height', () => {
    const body = splitFlange(getDefaultHolder('er16')!.segments).body;
    for (const f of HOLDER_FLANGES) {
      const legacy = [...body, ...LEGACY_FLANGE_SEGMENTS[f].map(s => ({...s}))];
      const tool: Tool = {number: 1, diameter: 6, fluteLength: 12, shankDiameter: 6, shape: 'flat', angle: 90,
        source: 'comment', stickout: 25, holder: legacy};
      const group = buildToolAssembly(tool);
      expect(groupBounds(group).max.z).toBeCloseTo(25 + holderTotalHeight(withFlange(body, f)), 3);
      expect(!!group.getObjectByName('holder-flange-notch')).toBe(!!FLANGE_SPECS[f].orientationNotch);
      disposeToolGroup(group);
    }
  });

  test('[R261] [R258] a steel-nut segment gets the same spanner slots in a bright steel material', () => {
    const holder = [
      {heightMm: 22.5, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'steel-nut' as const},
      {heightMm: 20, bottomDiameterMm: 40, topDiameterMm: 40, finish: 'dark' as const},
    ];
    const group = buildToolAssembly({number: 1, diameter: 10, fluteLength: 20, shankDiameter: 10, shape: 'flat', angle: 90,
      source: 'comment', stickout: 28, holder});
    const band = group.getObjectByName('holder-seg-0-nut-slots') as THREE.Mesh;
    expect(band).toBeDefined();
    expect(group.getObjectByName('holder-seg-0-nut-slot-faces')).toBeDefined();
    const color = (band.material as THREE.MeshPhongMaterial).color.getHex();
    expect(color).toBe(0xaab4bf);
    expect(color).not.toBe(0x090b0d);  // not the black-oxide nut
  });

  test('[R261] ER32 nut renders 6 hook-spanner slots 5.2 mm wide, 2.75 mm deep, 19 mm long, open at the nose (bottom); other nuts scale', () => {
    expect(nutSlotParams(50, 22.5)).toEqual({count: 6, widthMm: 5.2, depthMm: 2.75, lengthMm: 19});
    const er11 = nutSlotParams(19, 14);
    expect(er11.count).toBe(4);
    expect(er11.widthMm).toBeCloseTo(5.2 * 19 / 50, 6);
    expect(er11.depthMm).toBeCloseTo(2.75 * 19 / 50, 6);
    expect(er11.lengthMm).toBeCloseTo(19 * 14 / 22.5, 6);
    expect(nutSlotParams(42, 20).count).toBe(6);

    const stickout = 28;
    const group = buildToolAssembly({number: 1, diameter: 10, fluteLength: 20, shankDiameter: 10, shape: 'flat', angle: 90,
      source: 'comment', stickout, holder: getDefaultHolder('er32')!.segments});
    const faces = group.getObjectByName('holder-seg-0-nut-slot-faces') as THREE.Mesh;
    const fb = meshBox(faces);
    expect(fb.min.z).toBeCloseTo(stickout, 4);
    expect(fb.max.z).toBeCloseTo(stickout + 19, 4);
    const pos = faces.geometry.getAttribute('position') as THREE.BufferAttribute;
    // Each slot: parallel walls 5.2 mm apart and a flat floor 2.75 mm below the Ø50 rim, at 60° steps
    const floorAngles = new Set<number>();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i);
      for (let k = 0; k < 6; k++) {
        const t = k * Math.PI / 3;
        const v = x * Math.cos(t) + y * Math.sin(t), u = -x * Math.sin(t) + y * Math.cos(t);
        if (Math.abs(v - 22.25) < 1e-3 && Math.abs(Math.abs(u) - 2.6) < 1e-3) floorAngles.add(k);
      }
    }
    expect([...floorAngles].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    // The slotted rim keeps the Ø50 envelope; collision still uses the revolved segment
    expect(maxRadius(group.getObjectByName('holder-seg-0-nut-slots')!)).toBeCloseTo(25, 3);
    disposeToolGroup(group);
  });

  test('[R261] Weldon 1/2" and Drill chuck 13mm holders match exact Z range, max diameter, and knurled grip bands', () => {
    const weldon = getDefaultHolder('weldon-1-2')!;
    const weldonTool: Tool = {
      diameter: 12.7, fluteLength: 25, shankDiameter: 12.7, shape: 'flat', angle: 90,
      source: 'comment', stickout: 35, holder: weldon.segments,
    };
    const wg = buildToolAssembly(weldonTool);
    const wb = groupBounds(wg);
    expect(wb.min.z).toBeCloseTo(0, 4);
    expect(wb.max.z).toBeCloseTo(35 + holderTotalHeight(weldon.segments), 3);
    expect(maxRadius(wg)).toBeCloseTo(holderMaxDiameter(weldon.segments) / 2, 2);
    expect(wg.getObjectByName('holder-seg-0-nut-slots')).toBeUndefined();
    disposeToolGroup(wg);

    const chuck = getDefaultHolder('chuck-13')!;
    const drillTool: Tool = {
      diameter: 8, fluteLength: 32, shankDiameter: 8, shape: 'v', angle: 118,
      source: 'comment', stickout: 45, holder: chuck.segments,
    };
    const cg = buildToolAssembly(drillTool);
    const cb = groupBounds(cg);
    expect(cb.min.z).toBeCloseTo(0, 4);
    expect(cb.max.z).toBeCloseTo(45 + holderTotalHeight(chuck.segments), 3);
    expect(maxRadius(cg)).toBeCloseTo(holderMaxDiameter(chuck.segments) / 2, 2);
    // Drill chuck sleeve (segment 1) has fluted knurl bands
    expect(cg.getObjectByName('holder-seg-1-knurl-0')).toBeDefined();
    expect(cg.getObjectByName('holder-seg-1-knurl-1')).toBeDefined();
    disposeToolGroup(cg);
  });

  test('[R261] Woodruff cutter with holder renders narrow shank between flutes and holder nose', () => {
    const er16 = getDefaultHolder('er16')!;
    const woodruff: Tool = {
      diameter: 20, fluteLength: 3, shankDiameter: 8, shape: 'flat', angle: 90,
      source: 'comment', stickout: 25, holder: er16.segments,
    };
    const g = buildToolAssembly(woodruff);
    const cutter = g.getObjectByName('cutter') as THREE.Mesh;
    const shank = g.getObjectByName('shank') as THREE.Mesh;
    expect(meshBox(cutter).max.z).toBeCloseTo(3, 4);
    expect(meshBox(cutter).max.x).toBeCloseTo(10, 3);
    expect(meshBox(shank).min.z).toBeCloseTo(3, 4);
    expect(meshBox(shank).max.z).toBeCloseTo(25, 4);
    expect(meshBox(shank).max.x).toBeCloseTo(4, 3);
    disposeToolGroup(g);
  });

  test('[R260] [R261] resolves holder from tool-table fallback when G-code lacks HOLDER= and invalidates cache key on edits', () => {
    const er16 = getDefaultHolder('er16')!;
    const er32 = getDefaultHolder('er32')!;
    const extTool: Tool = {number: 2, diameter: 6, fluteLength: 15, shape: 'flat', angle: 90, source: 'comment'};

    // Initially no fallback -> plain key and single mesh
    const plainKey = toolAssemblyKey(extTool);
    expect(plainKey.startsWith('plain|')).toBe(true);
    expect(buildToolAssembly(extTool).children).toHaveLength(1);

    // User configures ER16 on T2 in Tools -> Geometry
    setToolHolderFallback(n => n == 2 ? {stickoutMm: 26, segments: er16.segments, holderName: 'ER16'} : undefined);
    const er16Key = toolAssemblyKey(extTool);
    expect(er16Key.startsWith('holder|')).toBe(true);
    expect(er16Key).not.toBe(plainKey);
    const g1 = buildToolAssembly(extTool);
    expect(groupBounds(g1).max.z).toBeCloseTo(26 + holderTotalHeight(er16.segments), 3);

    // User edits T2 to ER32 with 32mm stickout -> key changes immediately
    setToolHolderFallback(n => n == 2 ? {stickoutMm: 32, segments: er32.segments, holderName: 'ER32'} : undefined);
    const er32Key = toolAssemblyKey(extTool);
    expect(er32Key).not.toBe(er16Key);
    const g2 = buildToolAssembly(extTool);
    expect(groupBounds(g2).max.z).toBeCloseTo(32 + holderTotalHeight(er32.segments), 3);
    disposeToolGroup(g1);
    disposeToolGroup(g2);
  });

  test('[R261] disposeToolGroup disposes every child geometry and material and clears the group', () => {
    const er16 = getDefaultHolder('er16')!;
    const tool: Tool = {
      diameter: 6, fluteLength: 16, shape: 'flat', angle: 90, source: 'comment',
      stickout: 24, holder: er16.segments,
    };
    const g = buildToolAssembly(tool);
    const geomSpies: jest.SpyInstance[] = [];
    const matSpies: jest.SpyInstance[] = [];
    g.traverse(child => {
      if (child instanceof THREE.Mesh) {
        geomSpies.push(jest.spyOn(child.geometry, 'dispose'));
        matSpies.push(jest.spyOn(child.material as THREE.Material, 'dispose'));
      }
    });
    expect(geomSpies.length).toBeGreaterThan(3);
    disposeToolGroup(g);
    for (const s of geomSpies) expect(s).toHaveBeenCalledTimes(1);
    for (const s of matSpies) expect(s).toHaveBeenCalledTimes(1);
    expect(g.children).toHaveLength(0);
  });

  test('[R261] [R283] PROBE tool builds ruby ball tip, tapered stylus, dark+silver body, shank, and optional holder', () => {
    const er16 = getDefaultHolder('er16')!;
    const probeTool: Tool = {
      number: 15,
      kind: 'PROBE',
      diameter: 2,
      shankDiameter: 10,
      shape: 'ball',
      angle: 90,
      source: 'comment',
      stickout: 65,
      holder: er16.segments,
    };
    const ballTool: Tool = {...probeTool, kind: 'BALL'};
    expect(toolAssemblyKey(probeTool)).not.toBe(toolAssemblyKey(ballTool));
    expect(toolAssemblyKey(probeTool).startsWith('probe|')).toBe(true);

    const g = buildToolAssembly(probeTool);
    const tip = g.getObjectByName('probe-tip') as THREE.Mesh;
    const stylus = g.getObjectByName('probe-stylus') as THREE.Mesh;
    const ring = g.getObjectByName('probe-body-ring') as THREE.Mesh;
    const body = g.getObjectByName('probe-body') as THREE.Mesh;
    const collar = g.getObjectByName('probe-collar') as THREE.Mesh;
    const shank = g.getObjectByName('shank') as THREE.Mesh;
    expect(tip).toBeDefined();
    expect(stylus).toBeDefined();
    expect(ring).toBeDefined();
    expect(body).toBeDefined();
    expect(collar).toBeDefined();
    expect(shank).toBeDefined();
    expect(g.getObjectByName('holder-seg-0')).toBeDefined();

    // Ruby ball tip has lowest point at z=0 and diameter = 2 mm
    const tipBox = meshBox(tip);
    expect(tipBox.min.z).toBeCloseTo(0, 3);
    expect(tipBox.max.z).toBeCloseTo(2, 3);
    expect(tipBox.max.x - tipBox.min.x).toBeCloseTo(2, 2);
    expect((tip.material as THREE.MeshPhongMaterial).color.getHex()).toBe(0xc81d3d);
    expect((body.material as THREE.MeshPhongMaterial).color.getHex()).toBe(0x22272e);

    // Total assembly height matches stickout + holder height
    const total = groupBounds(g);
    expect(total.min.z).toBeCloseTo(0, 3);
    expect(total.max.z).toBeCloseTo(65 + holderTotalHeight(er16.segments), 2);
    disposeToolGroup(g);
  });
});

describe('collet in ER/TG nut noses ([R261], [E293])', () => {
  const er32Tool = (holderName?: string): Tool => ({
    number: 1, diameter: 10, fluteLength: 20, shankDiameter: 10, shape: 'flat', angle: 90, source: 'comment',
    stickout: 28, holder: getDefaultHolder('er32')!.segments, ...(holderName ? {holderName} : {}),
  });

  test('[E293] [R261] an ER32 nose renders a recessed Ø33 collet with 8 slits, bore = shank, behind a chamfered lip', () => {
    const group = buildToolAssembly(er32Tool('ER32'));
    const collet = group.getObjectByName('holder-seg-0-collet') as THREE.Group;
    expect(collet).toBeDefined();
    const c = collet.userData;
    expect(c.frontDiameterMm).toBeCloseTo(33, 6);
    expect(c.boreDiameterMm).toBe(10);
    expect(c.slitCount).toBe(8);
    expect(c.recessMm).toBeCloseTo(1, 6);
    expect(c.lipDiameterMm).toBeLessThan(33);
    expect(c.lipDiameterMm).toBeGreaterThan(28);
    expect(c.chamferMm).toBeGreaterThan(0);
    // Collet face 1 mm behind the nut face at z = stickout, from the bore out to Ø33
    const face = group.getObjectByName('holder-seg-0-collet-face') as THREE.Mesh;
    expect(meshBox(face).min.z).toBeCloseTo(29, 4);
    expect(maxRadius(face)).toBeCloseTo(16.5, 3);
    const pos = face.geometry.getAttribute('position') as THREE.BufferAttribute;
    let minR = Infinity;
    for (let i = 0; i < pos.count; i++) minR = Math.min(minR, Math.hypot(pos.getX(i), pos.getY(i)));
    expect(minR).toBeCloseTo(5, 3);
    // 8 slits, 2 triangles each
    const slits = group.getObjectByName('holder-seg-0-collet-slits') as THREE.Mesh;
    expect(slits.geometry.getAttribute('position').count).toBe(8 * 6);
    // The nut's nose face has the front opening: no nut geometry inside the lip at the nose face
    const core = group.getObjectByName('holder-seg-0') as THREE.Mesh;
    const cp = core.geometry.getAttribute('position') as THREE.BufferAttribute;
    let coreMinR = Infinity;
    for (let i = 0; i < cp.count; i++) {
      if (cp.getZ(i) < 28 + 1.5) coreMinR = Math.min(coreMinR, Math.hypot(cp.getX(i), cp.getY(i)));
    }
    expect(coreMinR).toBeCloseTo(c.lipDiameterMm / 2, 3);
    // The shank continues up into the collet bore
    expect(meshBox(group.getObjectByName('shank') as THREE.Mesh).max.z).toBeGreaterThan(29);
    disposeToolGroup(group);
  });

  test('[E293] [R261] nothing closes the nut opening; collet face and lip chamfer face -Z (toward the tip)', () => {
    const group = buildToolAssembly(er32Tool('ER32'));
    const c = group.getObjectByName('holder-seg-0-collet')!.userData;
    const rLip = c.lipDiameterMm / 2;
    // Per-triangle (winding) normals of every mesh inside the lip radius near the nose face
    const facing = (name: string, zMax: number) => {
      const mesh = group.getObjectByName(name) as THREE.Mesh;
      const geo = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry;
      const p = geo.getAttribute('position') as THREE.BufferAttribute;
      const nrm = geo.getAttribute('normal') as THREE.BufferAttribute;
      let down = 0, up = 0, normalsDown = true;
      for (let i = 0; i < p.count; i += 3) {
        const [a, b, d] = [0, 1, 2].map(k => new THREE.Vector3().fromBufferAttribute(p, i + k));
        const cen = a.clone().add(b).add(d).divideScalar(3);
        if (Math.hypot(cen.x, cen.y) >= rLip - 1e-3 || cen.z > zMax) continue;
        const nz = b.clone().sub(a).cross(d.clone().sub(a)).z;
        if (Math.abs(nz) < 1e-9) continue;  // vertical walls
        if (nz < 0) down++; else up++;
        for (let k = 0; k < 3; k++) if (nrm.getZ(i + k) > 1e-6) normalsDown = false;
      }
      return {down, up, normalsDown};
    };
    // No nut geometry (closed cap) inside the lip opening at the nose
    for (const n of ['holder-seg-0', 'holder-seg-0-nut-slots', 'holder-seg-0-nut-slot-faces']) {
      const f = facing(n, 28 + c.recessMm - 1e-3);
      expect(f.down + f.up).toBe(0);
    }
    const face = facing('holder-seg-0-collet-face', 28 + c.recessMm + 0.5);
    expect(face.down).toBeGreaterThan(0);
    expect(face.up).toBe(0);
    expect(face.normalsDown).toBe(true);
    const slits = facing('holder-seg-0-collet-slits', 29.5);
    expect(slits.down).toBe(8 * 2);
    expect(slits.up).toBe(0);
    // Lip chamfer (rLip..rLip + chamfer at the nose face): winding and normals face -Z
    const core = group.getObjectByName('holder-seg-0') as THREE.Mesh;
    const geo = core.geometry.index ? core.geometry.toNonIndexed() : core.geometry;
    const p = geo.getAttribute('position') as THREE.BufferAttribute, nrm = geo.getAttribute('normal') as THREE.BufferAttribute;
    let chamfer = 0;
    for (let i = 0; i < p.count; i += 3) {
      const [a, b, d] = [0, 1, 2].map(k => new THREE.Vector3().fromBufferAttribute(p, i + k));
      const cen = a.clone().add(b).add(d).divideScalar(3);
      const r = Math.hypot(cen.x, cen.y);
      if (cen.z > 28 + c.chamferMm || r > rLip + c.chamferMm + 1e-3) continue;
      const nz = b.clone().sub(a).cross(d.clone().sub(a)).z;
      if (Math.abs(nz) < 1e-9) continue;  // bore wall
      expect(nz).toBeLessThan(0);
      chamfer++;
      for (let k = 0; k < 3; k++) expect(nrm.getZ(i + k)).toBeLessThan(0);
    }
    expect(chamfer).toBeGreaterThan(0);
    disposeToolGroup(group);
  });

  test('[R261] collet front diameters follow DIN 6499 and fit inside the nut; 6 slits below ER20', () => {
    const nose = (name: string) => getDefaultHolder(name)!.segments[0];
    expect(colletNoseParams('ER11', nose('er11'), 3)).toMatchObject({frontDiameterMm: 11.5, slitCount: 6});
    expect(colletNoseParams('ER16', nose('er16'), 6)).toMatchObject({frontDiameterMm: 17, slitCount: 6});
    expect(colletNoseParams('ER16-mini', nose('er16-mini'), 6)!.frontDiameterMm).toBe(17);
    expect(colletNoseParams('ER20', nose('er20'), 6)).toMatchObject({frontDiameterMm: 21, slitCount: 8});
    expect(colletNoseParams('ER25', nose('er25'), 6)!.frontDiameterMm).toBe(26);
    expect(colletNoseParams('TG100', nose('tg100'), 12.7)!.frontDiameterMm).toBe(33);
    // Clamped inside a small nut: Ø20 nut with ER32 name
    const small = {heightMm: 15, bottomDiameterMm: 20, topDiameterMm: 20, finish: 'nut' as const};
    expect(colletNoseParams('ER32', small, 4)!.frontDiameterMm).toBeLessThan(20);
    // Not a collet-nut nose, or a shank that fills the opening
    expect(colletNoseParams('ER32', {...small, finish: 'steel'}, 4)).toBeUndefined();
    expect(colletNoseParams('ER32', nose('er32'), 32)).toBeUndefined();
    expect(colletNoseParams('Weldon 1/2"', nose('er32'), 10)).toBeUndefined();
  });

  test('[R261] Weldon and unnamed holders get no collet; a steel-nut ER nose does', () => {
    const weldon = getDefaultHolder('weldon-1-2')!;
    const wg = buildToolAssembly({diameter: 12.7, fluteLength: 25, shankDiameter: 12.7, shape: 'flat', angle: 90,
      source: 'comment', stickout: 35, holder: weldon.segments, holderName: weldon.name});
    expect(wg.getObjectByName('holder-seg-0-collet')).toBeUndefined();
    disposeToolGroup(wg);
    const unnamed = buildToolAssembly(er32Tool());
    expect(unnamed.getObjectByName('holder-seg-0-collet')).toBeUndefined();
    disposeToolGroup(unnamed);
    const steel = buildToolAssembly({...er32Tool('ER32'),
      holder: [{...getDefaultHolder('er32')!.segments[0], finish: 'steel-nut'}, ...getDefaultHolder('er32')!.segments.slice(1)]});
    expect(steel.getObjectByName('holder-seg-0-collet')).toBeDefined();
    disposeToolGroup(steel);
  });

  test('[R261] the collet is render-only: holder envelope, collision radius and cache key by name', () => {
    const segs = getDefaultHolder('er32')!.segments;
    const g = buildToolAssembly(er32Tool('ER32'));
    expect(maxRadius(g.getObjectByName('holder-seg-0-collet')!)).toBeLessThan(25);
    expect(holderRadiusAt(segs, 0)).toBe(25);
    expect(holderRadiusAt(segs, 0.5)).toBe(25);
    const b = groupBounds(g);
    expect(b.max.z).toBeCloseTo(28 + holderTotalHeight(segs), 3);
    expect(maxRadius(g)).toBeCloseTo(holderMaxDiameter(segs) / 2, 2);
    disposeToolGroup(g);
    expect(toolAssemblyKey(er32Tool('ER32'))).not.toBe(toolAssemblyKey(er32Tool()));
  });
});
