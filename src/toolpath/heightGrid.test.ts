import {buildGridInput, computeHeightGrid} from './heightGrid';
import {chooseSimulation} from './simMethod';
import {buildModel} from './gcodeModel';
import {defaultStock, StockBox} from './stockBox';
import {Coordinate} from '../events/eventbus';

const origin = () => new Coordinate(0, 0, 0);
const STOCK: StockBox = {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10};

/** Runs the grid for G-code on STOCK with 0.1 mm cells and returns a height lookup. */
function grid(gcode: string, stock = STOCK, cell = 0.1) {
  const model = buildModel(gcode, origin());
  const {input} = buildGridInput(model, stock, cell);
  const out = computeHeightGrid(input);
  const heightAt = (x: number, y: number) => {
    const i = Math.round((x - input.x0) / cell), j = Math.round((y - input.y0) / cell);
    return out.positions[3 * (j * input.nx + i) + 2];
  };
  return {model, input, out, heightAt};
}

describe('height grid', () => {
  test('flat end mill, level move: flat bottom, vertical edge at the tool radius', () => {
    const {heightAt} = grid('(TOOL T1 D=6)\nG0 X10 Y10\nG1 Z-2\nX30\n');
    expect(heightAt(20, 10)).toBeCloseTo(-2, 5);
    expect(heightAt(20, 12.9)).toBeCloseTo(-2, 5);
    expect(heightAt(20, 13.2)).toBeCloseTo(0, 5);
    expect(heightAt(8, 10)).toBeCloseTo(-2, 5);   // round end
    expect(heightAt(6.8, 10)).toBeCloseTo(0, 5);
  });

  test('ball end mill, level move: circular groove profile', () => {
    const {heightAt} = grid('(TOOL T1 D=6 TYPE=BALL)\nG0 X10 Y10\nG1 Z-2\nX30\n');
    expect(heightAt(20, 10)).toBeCloseTo(-2, 4);
    expect(heightAt(20, 12)).toBeCloseTo(-2 + 3 - Math.sqrt(5), 4);
    expect(heightAt(20, 11)).toBeCloseTo(-2 + 3 - Math.sqrt(8), 4);
    expect(heightAt(20, 13)).toBeCloseTo(0, 5);  // the ball meets the surface at 2.83 mm
  });

  test('bull nose end mill: flat bottom with rounded corners', () => {
    const {heightAt} = grid('(TOOL T1 D=6)\n(TOOL_CR=1)\nG0 X10 Y10\nG1 Z-2\nX30\n');
    expect(heightAt(20, 10)).toBeCloseTo(-2, 4);
    expect(heightAt(20, 12)).toBeCloseTo(-2, 4);                         // flat out to R - r = 2
    expect(heightAt(20, 12.5)).toBeCloseTo(-2 + 1 - Math.sqrt(0.75), 4);  // on the corner radius
  });

  test('bull nose, sloped move: lowest point found along the ramp', () => {
    const {heightAt} = grid('(TOOL T1 D=6)\n(TOOL_CR=1)\nG0 X10 Y10\nG1 Z0\nX30 Z-4\n');
    expect(heightAt(20, 10)).toBeCloseTo(-2 - 0.2 * 2, 1);  // the flat reaches 2 mm further, 0.2 mm/mm lower
    expect(heightAt(30, 10)).toBeCloseTo(-4, 4);
  });

  test('tube stock: volume without the hole, no surface over the hole', () => {
    const tube: StockBox = {x0: -20, y0: -20, x1: 20, y1: 20, top: 0, bottom: -10, round: true, inner: 20};
    const {out, input} = grid('(TOOL T1 D=6)\nG0 X50 Y50\n', tube, 0.2);
    expect(input.innerRadius).toBe(10);
    expect(out.volume).toBeCloseTo(Math.PI * (400 - 100) * 10, -2);  // within the grid's resolution
    // no vertex of the top surface lies in the hole
    for (let v = 0; v < input.nx * input.ny; v++) {
      expect(Math.hypot(out.positions[3 * v], out.positions[3 * v + 1])).toBeGreaterThan(9.99);
    }
  });

  test('V bit plunge: cone', () => {
    const {heightAt} = grid('(TOOL T1 D=6 TYPE=V ANGLE=90)\nG0 X20 Y10\nG1 Z-2\n');
    expect(heightAt(20, 10)).toBeCloseTo(-2, 4);
    expect(heightAt(21, 10)).toBeCloseTo(-1, 4);
    expect(heightAt(20, 11.5)).toBeCloseTo(-0.5, 4);
    expect(heightAt(22.5, 10)).toBeCloseTo(0, 5);
  });

  test('ball end mill on a ramp: lowest point of the sweep, not of the tip', () => {
    const {heightAt} = grid('(TOOL T1 D=6 TYPE=BALL)\nG0 X10 Y10\nG1 Z-1\nX30 Z-3\n');
    // on the axis at x=20 the tip is at -2, but the ball reaches lower from further along the ramp
    const u = 0.1 * 3 / Math.sqrt(1.01);
    const expected = -2 - 0.1 * u + 3 - Math.sqrt(9 - u * u);
    expect(heightAt(20, 10)).toBeCloseTo(expected, 3);
    expect(heightAt(20, 10)).toBeLessThan(-2);
  });

  test('flat end mill on a ramp: the deepest end of the reachable part', () => {
    const {heightAt} = grid('(TOOL T1 D=6)\nG0 X10 Y10\nG1 Z0\nX30 Z-4\n');
    // the cell at x=20 is reached by the tool centre anywhere from x=17 to x=23: deepest at x=23
    expect(heightAt(20, 10)).toBeCloseTo(-4 * 13 / 20, 2);
  });

  test('sloped moves match a brute-force search for ball and V tools', () => {
    let seed = 1;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (const [shape, R, k] of [[1, 3, 0], [2, 3, 1 / Math.tan(Math.PI / 6)]] as const) {
      for (let n = 0; n < 20; n++) {
        const ax = 5 + rnd() * 10, ay = 5 + rnd() * 10, az = -rnd() * 4;
        const bx = 5 + rnd() * 30, by = 5 + rnd() * 10, bz = -rnd() * 4;
        const input = {
          x0: 0, y0: 0, nx: 81, ny: 41, cell: 0.5, top: 0, bottom: -10,
          segs: new Float32Array([ax, ay, az, bx, by, bz]), tools: new Float32Array([R, shape, k]),
          colors: {top: [1, 1, 1], side: [1, 1, 1], wall: [1, 1, 1], floorShallow: [1, 1, 1], floorDeep: [1, 1, 1]},
        };
        const out = computeHeightGrid(input);
        // compare random cells with dense sampling along the move (segment stored as float32)
        const s6 = input.segs;
        for (let q = 0; q < 30; q++) {
          const i = Math.floor(rnd() * 81), j = Math.floor(rnd() * 41);
          const px = i * 0.5, py = j * 0.5;
          let best = 0;
          for (let s = 0; s <= 20000; s++) {
            const t = s / 20000;
            const d = Math.hypot(px - (s6[0] + (s6[3] - s6[0]) * t), py - (s6[1] + (s6[4] - s6[1]) * t));
            if (d <= R) {
              const prof = shape == 1 ? R - Math.sqrt(R * R - d * d) : d * k;
              best = Math.min(best, s6[2] + (s6[5] - s6[2]) * t + prof);
            }
          }
          expect(out.positions[3 * (j * 81 + i) + 2]).toBeCloseTo(Math.max(best, -10), 2);
        }
      }
    }
  });

  test('cuts through the bottom leave a hole in the mesh', () => {
    const shallow = grid('(TOOL T1 D=6)\nG0 X20 Y10\nG1 Z-5\n');
    const through = grid('(TOOL T1 D=6)\nG0 X20 Y10\nG1 Z-12\n');
    expect(through.heightAt(20, 10)).toBeCloseTo(-10, 5);
    expect(through.out.index.length).toBeLessThan(shallow.out.index.length);
  });

  test('mesh is consistent', () => {
    const {out, input} = grid('(TOOL T1 D=6 TYPE=BALL)\nG0 X10 Y10\nG1 Z-2\nX30 Y15\n');
    const nVert = out.positions.length / 3;
    expect(out.index.reduce((a, b) => Math.max(a, b), 0)).toBeLessThan(nVert);
    for (let v = 0; v < input.nx * input.ny; v += 997) {
      const n = Math.hypot(out.normals[3 * v], out.normals[3 * v + 1], out.normals[3 * v + 2]);
      expect(n).toBeCloseTo(1, 5);
    }
    expect(out.maxDepth).toBeCloseTo(2, 3);
  });

  test('warnings for rapid cuts and cuts below the stock', () => {
    const model = buildModel('(TOOL T1 D=6)\nG0 X10 Y10\nG1 Z-12\nG0 X20\n', origin());
    const {warnings} = buildGridInput(model, STOCK, 0.5);
    expect(warnings.length).toBe(2);
  });
});

describe('choosing the simulation', () => {
  const choose = (gcode: string) => {
    const model = buildModel(gcode, origin());
    return chooseSimulation(model, model.hasCuts() ? defaultStock(model) : undefined).method;
  };

  test('2.5D pocket with a flat end mill uses layers', () => {
    expect(choose('(TOOL T1 D=6)\nG0 X0 Y0\nG1 Z-1\nX20\nY20\nX0\nG1 Z-2\nX20\nY20\nX0\n')).toBe('layers');
  });

  test('entry ramps and helices stay 2.5D', () => {
    expect(choose('(TOOL T1 D=6)\nG0 X0 Y0\nG1 Z0\nX5 Z-1\nX40\nY40\nX0\nY0\nG2 X0 Y0 I5 J0 Z-2\nX40\nY40\nX0\nY0\n'))
        .toBe('layers');
  });

  test('ball or V tools use the grid', () => {
    expect(choose('(TOOL T1 D=3.175 TYPE=BALL)\nG0 X0 Y0\nG1 Z-1\nX20\n')).toBe('grid');
    expect(choose('(1/4 60 deg v-bit)\nG0 X0 Y0\nG1 Z-1\nX20\n')).toBe('grid');
  });

  test('[R93] [R55] a Woodruff undercut plus a V chamfer stays in the layers (the grid cannot show undercuts)', () => {
    expect(choose('(TOOL T2 D=20)\n(TOOL_FL=3.)\n(TOOL_SD=8.)\nG0 X-20 Y10 Z5\nG1 Z-6 F100\nX60\nG0 Z5\n'
        + '(TOOL T3 TYPE=V D=12 ANGLE=90)\nG0 X0 Y0\nG1 Z-0.6\nX20\n')).toBe('layers');
  });

  test('a relief raster (moving up and down while cutting) uses the grid', () => {
    let g = '(TOOL T1 D=3.175)\nG0 X0 Y0\nG1 Z0\n';
    for (let y = 0; y < 10; y++) {
      for (let x = 1; x <= 20; x++) {
        g += `X${y % 2 ? 20 - x : x} Y${y} Z${(-1 - Math.sin(x / 3)).toFixed(3)}\n`;
      }
    }
    expect(choose(g)).toBe('grid');
  });

  test('unsupported: no cuts below Z0, rotary axes', () => {
    expect(choose('G0 X0 Y0 Z5\nG1 X10\n')).toBe('unsupported');
    expect(choose('(TOOL T1 D=6)\nG0 X0 Y0\nG1 Z-1\nX20 A90\n')).toBe('unsupported');
  });

  test('the mode can be forced', () => {
    const model = buildModel('(TOOL T1 D=6)\nG0 X0 Y0\nG1 Z-1\nX20\n', origin());
    expect(chooseSimulation(model, defaultStock(model), 'grid').method).toBe('grid');
  });
});

describe('tool shapes from comments', () => {
  test('TYPE and ANGLE in TOOL comments, shapes in descriptions', () => {
    const tool = (g: string) => buildModel(g + '\nG1 Z-1\n', origin()).moves[0].tool;
    expect(tool('(TOOL T1 D=3.175 TYPE=BALL)')).toMatchObject({diameter: 3.175, shape: 'ball'});
    expect(tool('(TOOL T2 D=6.35 TYPE=V ANGLE=60)')).toMatchObject({shape: 'v', angle: 60});
    expect(tool('(1/8 ball mill)')).toMatchObject({shape: 'ball'});
    expect(tool('(1/8 ball mill)').diameter).toBeCloseTo(3.175);
    expect(tool('(1/4 end mill)')).toMatchObject({shape: 'flat'});
    expect(tool('(90\u00b0 V-bit 1/2)')).toMatchObject({shape: 'v', angle: 90});
  });

  test('settings override the file', () => {
    const m = buildModel('(1/4 end mill)\nG1 Z-1\n', origin(), {toolShapeOverride: 'ball', toolDiameterOverride: 3});
    expect(m.moves[0].tool).toMatchObject({shape: 'ball', diameter: 3});
  });
});


describe('flute length and shank in the height grid', () => {
  const WOODRUFF = '(TOOL T2 D=20)\n(TOOL_FL=3.)\n(TOOL_SD=8.)\nG0 X-20 Y10 Z5\nG1 Z-6 F100\nX60\nG0 Z5\n';

  /** Grid run with the issues of simulateGrid (shank hits mapped to lines, plus undercut warnings). */
  function gridIssues(gcode: string) {
    const model = buildModel(gcode, origin());
    const {input, segMoves, issues} = buildGridInput(model, STOCK, 0.1);
    const out = computeHeightGrid(input);
    const lines = new Set<number>();
    out.shankHits.forEach((hit, s) => hit && lines.add(model.moves[segMoves[s]].line));
    return {lines: [...lines].sort((a, b) => a - b), issues: issues.map(i => i.message), out, input};
  }

  test('[R92] [R94] a pass deeper than the flutes: the surface above the flutes is not cut, the shank hit is found', () => {
    const {heightAt} = grid('(TOOL T3 D=6)\n(TOOL_FL=3.)\nG0 X-10 Y10 Z5\nG1 Z-5 F100\nX50\nG0 Z5\n');
    expect(heightAt(20, 10)).toBeCloseTo(0, 5);  // the stock top is 5 mm above the tip: out of reach of the flutes
    const {lines} = gridIssues('(TOOL T3 D=6)\n(TOOL_FL=3.)\nG0 X-10 Y10 Z5\nG1 Z-5 F100\nX50\nG0 Z5\n');
    expect(lines).toEqual([5]);
  });

  test('[E32] [R92] [R94] stepping down within the flute length cuts to depth without shank hits', () => {
    const g = '(TOOL T2 D=6)\n(TOOL_FL=3.)\nG0 X10 Y10 Z5\nG1 Z-2 F100\nX30\nZ-4\nX10\nG0 Z5\n';
    const {heightAt} = grid(g);
    expect(heightAt(20, 10)).toBeCloseTo(-4, 5);
    expect(gridIssues(g).lines).toEqual([]);
  });

  test('[R93] [R94] a Woodruff in the grid: its undercut is not shown and is reported, the shank hit too', () => {
    const {lines, issues} = gridIssues(WOODRUFF);
    expect(issues).toEqual(['3D simulation does not show the undercut cut by T2']);
    expect(lines).toEqual([6]);
    expect(grid(WOODRUFF).heightAt(20, 10)).toBeCloseTo(0, 5);
  });

  test('[R92] tools without a flute length still cut all the way up', () => {
    expect(grid('(TOOL T3 D=6)\nG0 X-10 Y10 Z5\nG1 Z-5 F100\nX50\n').heightAt(20, 10)).toBeCloseTo(-5, 5);
  });
});

describe('choosing the simulation for Woodruff cutters', () => {
  const choose = (gcode: string) => {
    const model = buildModel(gcode, origin());
    return chooseSimulation(model, model.hasCuts() ? defaultStock(model) : undefined).method;
  };
  const WOODRUFF = '(TOOL T2 D=20)\n(TOOL_FL=3.)\n(TOOL_SD=8.)\nG0 X-20 Y10 Z5\nG1 Z-6 F100\nX60\n';

  test('[R93] a narrow-neck tool keeps the program in 2.5D, even with many depths', () => {
    let g = WOODRUFF;
    for (let i = 1; i <= 60; i++) {
      g += `G1 Z${(-6 - i * 0.05).toFixed(2)}\nX${i % 2 ? -20 : 60}\n`;
    }
    expect(choose(g)).toBe('layers');
  });

  test('[R93] with a ball tool as well, the layers are still used (they draw the ball tip as steps)', () => {
    expect(choose(WOODRUFF + '(TOOL T3 D=6 TYPE=BALL)\nG1 Z-1\nX20\n')).toBe('layers');
  });

  test('[R93] a shank as wide as the cutter is not a narrow neck', () => {
    let g = '(TOOL T2 D=6)\n(TOOL_FL=3.)\n(TOOL_SD=6.)\nG0 X0 Y0\n';
    for (let i = 1; i <= 60; i++) {
      g += `G1 Z${(-i * 0.05).toFixed(2)}\nX${i % 2 ? 20 : 0}\n`;
    }
    expect(choose(g)).toBe('grid');  // more than 50 depths
  });
});

describe('tapered tools in the height grid', () => {
  test('[E34] [R95] a tapered flat end mill cuts sloped walls along its taper', () => {
    const tan10 = Math.tan(10 * Math.PI / 180);
    const {heightAt} = grid('(TOOL T1 TYPE=TAPER_FLAT D=2 FL=10 TAPER=10)\nG0 X5 Y10 Z5\nG1 Z-5 F100\nX35\n');
    expect(heightAt(20, 10)).toBeCloseTo(-5, 4);
    expect(heightAt(20, 11)).toBeCloseTo(-5, 4);                    // the tip radius
    expect(heightAt(20, 11.5)).toBeCloseTo(-5 + 0.5 / tan10, 3);   // on the taper
    expect(heightAt(20, 12)).toBeCloseTo(0, 5);                     // the taper reaches the top at 1 + 5 tan 10° = 1.88
  });

  test('[R95] sloped moves of tapered tools match a brute-force search', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const tanT = Math.tan(5 * Math.PI / 180), cosT = Math.cos(5 * Math.PI / 180), sinT = Math.sin(5 * Math.PI / 180);
    for (const [shape, R, k] of [[0, 1, 0], [1, 1, 0], [3, 1.5, 0.5]] as const) {
      const [dT, hT] = shape == 1 ? [R * cosT, R * (1 - sinT)] : shape == 3 ? [R - k + k * cosT, k * (1 - sinT)] : [R, 0];
      const base = (d: number) => shape == 1 ? R - Math.sqrt(R * R - d * d)
          : shape == 3 ? (d <= R - k ? 0 : k - Math.sqrt(Math.max(0, k * k - (d - R + k) ** 2))) : 0;
      const prof = (d: number) => d <= dT ? base(d) : hT + (d - dT) / tanT;
      for (let n = 0; n < 10; n++) {
        const ax = 5 + rnd() * 10, ay = 5 + rnd() * 10, az = -rnd() * 4;
        const bx = 5 + rnd() * 30, by = 5 + rnd() * 10, bz = -rnd() * 4;
        const input = {
          x0: 0, y0: 0, nx: 81, ny: 41, cell: 0.5, top: 0, bottom: -10,
          segs: new Float32Array([ax, ay, az, bx, by, bz]), tools: new Float32Array([R, shape, k]),
          flutes: new Float32Array([0, 0, tanT]),
          colors: {top: [1, 1, 1], side: [1, 1, 1], wall: [1, 1, 1], floorShallow: [1, 1, 1], floorDeep: [1, 1, 1]},
        };
        const out = computeHeightGrid(input);
        const s6 = input.segs;
        for (let q = 0; q < 30; q++) {
          const i = Math.floor(rnd() * 81), j = Math.floor(rnd() * 41);
          const px = i * 0.5, py = j * 0.5;
          let best = 0;
          for (let s = 0; s <= 20000; s++) {
            const t = s / 20000;
            const d = Math.hypot(px - (s6[0] + (s6[3] - s6[0]) * t), py - (s6[1] + (s6[4] - s6[1]) * t));
            best = Math.min(best, s6[2] + (s6[5] - s6[2]) * t + prof(d));
          }
          expect(out.positions[3 * (j * 81 + i) + 2]).toBeCloseTo(Math.max(best, -10), 2);
        }
      }
    }
  });

  test('[R95] tapered tools are simulated on the grid', () => {
    const model = buildModel('(TOOL T1 TYPE=TAPER_FLAT D=2 FL=10 TAPER=3)\nG0 X0 Y0\nG1 Z-1 F100\nX20\n', origin());
    expect(chooseSimulation(model, defaultStock(model)).method).toBe('grid');
  });

  test('[R149] pure vertical drill and spot_drill plunges remove a round conical-bottom hole on the height grid', () => {
    const stock = {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -15};
    // Ø6 118° drill at (20, 10) down to Z-10 -> center Z=-10, at r=2mm Z=-10 + 2/tan(59°) ≈ -8.80, outside r=3mm Z=0
    const drillModel = buildModel('(TOOL T1 TYPE=DRILL D=6.000 ANGLE=118.00)\nG0 X20 Y10 Z5\nG1 Z-10 F150\nG0 Z5\n', origin());
    const {input} = buildGridInput(drillModel, stock, 0.25);
    const out = computeHeightGrid(input);
    const heightAt = (x: number, y: number) => {
      const i = Math.round((x - input.x0) / input.cell);
      const j = Math.round((y - input.y0) / input.cell);
      return out.positions[3 * (j * input.nx + i) + 2];
    };
    expect(heightAt(20, 10)).toBeCloseTo(-10, 2);
    expect(heightAt(22, 10)).toBeCloseTo(-10 + 2 / Math.tan(59 * Math.PI / 180), 2);
    expect(heightAt(23.5, 10)).toBeCloseTo(0, 4);

    // Ø10 90° spot drill at (10, 10) down to Z-1.5 -> center Z=-1.5, at r=1mm Z=-0.5, at r=2mm Z=0
    const spotModel = buildModel('(TOOL T2 TYPE=SPOT_DRILL D=10.000 ANGLE=90.00)\nG0 X10 Y10 Z5\nG1 Z-1.5 F120\nG0 Z5\n', origin());
    const {input: sIn} = buildGridInput(spotModel, stock, 0.25);
    const sOut = computeHeightGrid(sIn);
    const sAt = (x: number, y: number) => {
      const i = Math.round((x - sIn.x0) / sIn.cell);
      const j = Math.round((y - sIn.y0) / sIn.cell);
      return sOut.positions[3 * (j * sIn.nx + i) + 2];
    };
    expect(sAt(10, 10)).toBeCloseTo(-1.5, 2);
    expect(sAt(11, 10)).toBeCloseTo(-0.5, 2);
    expect(sAt(12, 10)).toBeCloseTo(0, 4);
  });
});
