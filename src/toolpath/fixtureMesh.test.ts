import * as THREE from 'three';
import {FixtureSpec, fixtureGeometryWork, fixturePreview, ViseFixtureGeometry} from '../cam/camHolding';
import {DEFAULT_FIXTURES, kurtVise, viseBody} from '../cam/fixtures';
import {buildFixtureGroup, disposeFixtureGroup, setFixtureTheme} from './fixtureMesh';

// A Kurt 6" vise gripping the ±Y sides of a 50 mm wide stock whose bottom is at Z-20, jaws 10 high
const KURT6: FixtureSpec = {
  kind: 'vise', preset: 'kurt-6', bottomZ: -20, jawHeightMm: 10,
  jaws: [
    {point: [0, -25], normal: [0, -1], widthMm: 152.4, thicknessMm: 18.4},
    {point: [0, 25], normal: [0, 1], widthMm: 152.4, thicknessMm: 18.4},
  ],
};
const PLATE_BOTTOM = -10 - 44.45, BED_BOTTOM = -10 - 88;

const named = (g: THREE.Object3D, name: string) => g.children.filter(c => c.name == name) as THREE.Mesh[];
const boxOf = (o: THREE.Object3D) => new THREE.Box3().setFromObject(o);
const fill = (o: THREE.Object3D) => ((o as THREE.Mesh).material as THREE.MeshBasicMaterial).color.getHex();

describe('[R191] [R281] Kurt vise fixture mesh', () => {
  const geometry = fixtureGeometryWork(KURT6) as ViseFixtureGeometry;

  test('[E294] [R191] [R281] Kurt 6": cast-iron body with swoop, side windows, slotted base, jaw bodies and bolted plates', () => {
    const g = buildFixtureGroup(geometry);
    expect(named(g, 'cam-setup-vise-jaw-plate')).toHaveLength(2);
    expect(named(g, 'cam-setup-vise-jaw')).toHaveLength(2);
    expect(named(g, 'cam-setup-vise-screw')).toHaveLength(4);
    expect(named(g, 'cam-setup-vise-body')).toHaveLength(1);
    expect(named(g, 'cam-setup-vise-window')).toHaveLength(2);
    expect(named(g, 'cam-setup-vise-base')).toHaveLength(1);
    expect(named(g, 'cam-setup-vise-parallel')).toHaveLength(2);
    // no plain boxes for the old housings/bed, no back plate or way cover
    expect(named(g, 'cam-setup-vise-housing')).toHaveLength(0);
    expect(named(g, 'cam-setup-vise-bed')).toHaveLength(0);
    expect(g.children.filter(c => !c.userData.fixtureEdge)).toHaveLength(14);

    // jaw plates are exactly camHolding's jaw boxes: clamping faces at Y∓25
    const plates = named(g, 'cam-setup-vise-jaw-plate');
    const jawParts = geometry.parts.filter(p => p.role == 'jaw');
    plates.forEach((p, i) => expect(Array.from(p.geometry.getAttribute('position').array)).toEqual(Array.from(new Float32Array(jawParts[i].corners.flat()))));
    expect(boxOf(plates[0]).max.y).toBeCloseTo(-25, 4);
    expect(boxOf(plates[1]).min.y).toBeCloseTo(25, 4);

    // cap screws sit recessed inside their plates, 2 per plate either side of the centre
    const screws = named(g, 'cam-setup-vise-screw').map(boxOf);
    const plate0 = boxOf(plates[0]), plate1 = boxOf(plates[1]);
    expect(screws.filter(s => plate0.containsBox(s) && s.max.y <= -25.4)).toHaveLength(2);
    expect(screws.filter(s => plate1.containsBox(s) && s.min.y >= 25.4)).toHaveLength(2);
    expect(screws.filter(s => s.max.x < 0)).toHaveLength(2);

    // body: flat top at the plate bottom, the base flange below it, wider than the body
    const body = boxOf(named(g, 'cam-setup-vise-body')[0]);
    const base = boxOf(named(g, 'cam-setup-vise-base')[0]);
    expect(body.max.z).toBeCloseTo(PLATE_BOTTOM, 3);
    expect(base.min.z).toBeCloseTo(BED_BOTTOM, 3);
    expect(base.max.z).toBeCloseTo(body.min.z, 3);
    expect(base.max.x - base.min.x).toBeGreaterThan(body.max.x - body.min.x + 10);
    expect(body.max.x - body.min.x).toBeCloseTo(152.4 + 8, 3);
    // the swoop: past the jaw bodies at the longer free end (−Y, behind the first jaw) the body drops toward the base
    const pos = named(g, 'cam-setup-vise-body')[0].geometry.getAttribute('position');
    let endTop = -Infinity;
    for (let i = 0; i < pos.count; i++) if (pos.getY(i) < body.min.y + 0.01) endTop = Math.max(endTop, pos.getZ(i));
    expect(endTop).toBeLessThan(PLATE_BOTTOM - 20);
    expect(body.min.y).toBeLessThan(-(25 + 18.4 + 50));
    // windows: recessed just inside each long side, low on the body
    const windows = named(g, 'cam-setup-vise-window').map(boxOf);
    expect(windows.map(w => w.min.x < 0)).toEqual([true, false]);
    for (const w of windows) {
      expect(body.containsBox(w)).toBe(true);
      expect(w.max.z).toBeLessThan(PLATE_BOTTOM - 10);
    }
    // cheap: a few hundred triangles in total
    const tris = g.children.filter(c => !c.userData.fixtureEdge)
        .reduce((n, c) => n + ((c as THREE.Mesh).geometry.index?.count ?? (c as THREE.Mesh).geometry.getAttribute('position').count) / 3, 0);
    expect(tris).toBeLessThan(1500);
  });

  test('[E294] [R191] theme colours: dark cast iron and bright steel, lighter in the dark theme; shared materials freed once', () => {
    const g = buildFixtureGroup(geometry);
    const plate = named(g, 'cam-setup-vise-jaw-plate')[0], body = named(g, 'cam-setup-vise-body')[0];
    expect(fill(plate)).toBe(0xa3afbb);
    expect(fill(body)).toBe(0x33383e);
    expect(named(g, 'cam-setup-vise-screw').every(s => s.material == named(g, 'cam-setup-vise-screw')[0].material)).toBe(true);
    expect(body.material).toMatchObject({transparent: true, depthWrite: false});
    setFixtureTheme(g, true);
    expect(fill(plate)).toBe(0xe2e8f0);
    expect(fill(body)).toBe(0x5f6873);
    expect(fill(buildFixtureGroup(geometry, true).children.find(c => c.name == 'cam-setup-vise-body')!)).toBe(0x5f6873);
    const dispose = jest.spyOn(body.material as THREE.Material, 'dispose');
    disposeFixtureGroup(g);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  test('[E294] [R191] the swoop follows the longer free end when the jaws are reversed', () => {
    const flipped = fixtureGeometryWork({...KURT6, jaws: [KURT6.jaws[1], KURT6.jaws[0]]}) as ViseFixtureGeometry;
    const body = boxOf(named(buildFixtureGroup(flipped), 'cam-setup-vise-body')[0]);
    expect(body.max.y).toBeGreaterThan(25 + 18.4 + 50);
  });

  test('[R191] a custom vise stays two plain jaw blocks', () => {
    const g = buildFixtureGroup(fixtureGeometryWork({...KURT6, preset: undefined})!);
    expect(named(g, 'cam-setup-jaw')).toHaveLength(2);
    expect(g.children.filter(c => !c.userData.fixtureEdge)).toHaveLength(2);
  });
});

describe('[R191] [R308] library vise styles and chuck steps', () => {
  test('[R191] a plain-style vise draws plates, jaw bodies, body and a wider base flange as plain boxes', () => {
    const plain = {...viseBody(kurtVise('kurt-6')), style: 'plain' as const};
    const g = buildFixtureGroup(fixtureGeometryWork({...KURT6, preset: undefined, vise: plain})!);
    expect(named(g, 'cam-setup-jaw')).toHaveLength(2);
    expect(named(g, 'cam-setup-vise-housing')).toHaveLength(2);
    expect(named(g, 'cam-setup-vise-bed')).toHaveLength(1);
    expect(named(g, 'cam-setup-vise-base')).toHaveLength(1);
    expect(named(g, 'cam-setup-vise-body')).toHaveLength(0);
    const bed = boxOf(named(g, 'cam-setup-vise-bed')[0]), base = boxOf(named(g, 'cam-setup-vise-base')[0]);
    expect(bed.min.z).toBeCloseTo(BED_BOTTOM + 8.71, 4);
    expect(bed.max.z).toBeCloseTo(PLATE_BOTTOM, 4);
    expect(base.min.z).toBeCloseTo(BED_BOTTOM, 4);
    expect(base.max.x - base.min.x).toBeCloseTo(198.896, 3);
  });

  test('[R191] a Kurt-style library vise takes its flange from the fixture', () => {
    const body = {...viseBody(kurtVise('kurt-6')), baseWidthMm: 220, baseHeightMm: 15};
    const g = buildFixtureGroup(fixtureGeometryWork({...KURT6, preset: undefined, vise: body})!);
    const base = boxOf(named(g, 'cam-setup-vise-base')[0]);
    expect(base.max.x - base.min.x).toBeCloseTo(220, 3);
    expect(base.max.z - base.min.z).toBeCloseTo(15, 4);
  });

  test('[R191] [R309] chuck jaws have 1, 2 or 3 steps; the preview clamps a sample stock', () => {
    const chuck = DEFAULT_FIXTURES.find(f => f.id == '3-jaw-100mm')! as any;
    const count = (steps: number) => {
      const {spec} = fixturePreview({...chuck, jawSteps: steps});
      return (fixtureGeometryWork(spec) as any).jaws.length;
    };
    expect([count(1), count(2), count(3)]).toEqual([3, 6, 9]);
    const vise = fixturePreview(kurtVise('kurt-4'));
    expect(vise.spec).toMatchObject({kind: 'vise', preset: 'kurt-4'});
    expect(vise.stock.shape).toBe('box');
    const g = buildFixtureGroup(fixtureGeometryWork(vise.spec)!);
    expect(named(g, 'cam-setup-vise-body')).toHaveLength(1);
  });
});

