import {buildGridInput, computeHeightGrid, gridCellSize, simulateGrid} from './heightGrid';
import {buildModel, GCodeModel} from './gcodeModel';
import {StockBox, stockVolume} from './stockBox';
import {MAX_GRID_CELL} from './simMethod';
import {Coordinate} from '../events/eventbus';

const origin = () => new Coordinate(0, 0, 0);
// small stock: the grid uses its finest cell (0.05 mm), 81 x 61 cells
const STOCK: StockBox = {x0: 0, y0: 0, x1: 4, y1: 3, top: 0, bottom: -2};
const BIG: StockBox = {x0: 0, y0: 0, x1: 40, y1: 20, top: 0, bottom: -10};
const GCODE = '(TOOL T1 D=1 TYPE=BALL)\nG0 X1 Y1\nG1 Z-0.5\nX3 Y2 Z-0.8\n';
const model = () => buildModel(GCODE, origin());

/** The same simulation run directly on the main thread, with fresh (not transferred) buffers. */
const mainThread = (m: GCodeModel, stock: StockBox) => computeHeightGrid(buildGridInput(m, stock).input);

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsText(blob);
  });
}

/** Emulates a transfer: the sender's buffers become detached (length 0), the receiver gets new ones. */
function transfer<T>(data: T, buffers: ArrayBuffer[]): T {
  const moved = new Map<ArrayBuffer, ArrayBuffer>();
  for (const b of buffers) {
    moved.set(b, (b as any).transfer());
  }
  const clone = (v: any): any => {
    if (ArrayBuffer.isView(v)) {
      const ta = v as Float32Array;
      const buf = moved.get(ta.buffer as ArrayBuffer) ?? ta.buffer.slice(0);
      return new (ta.constructor as any)(buf);
    }
    if (Array.isArray(v)) {
      return v.map(clone);
    }
    if (v && typeof v == 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
    }
    return v;
  };
  return clone(data);
}

type Mode = 'run' | 'error' | 'hold';

/**
 * A fake Worker that runs the generated script against a fake `self` (so the real computeHeightGrid
 * source runs "inside the worker"), or reports an error, or holds the message until released.
 */
class FakeWorker {
  static mode: Mode = 'run';
  static throwOnCreate: Error | undefined;
  static instances: FakeWorker[] = [];

  onmessage: ((e: { data: any }) => void) | null = null;
  onerror: ((e: any) => void) | null = null;
  terminated = false;
  received: any;
  private readonly source: Promise<string>;
  private readonly mode = FakeWorker.mode;
  private pending?: () => Promise<void>;

  constructor(readonly url: string) {
    if (FakeWorker.throwOnCreate) {
      throw FakeWorker.throwOnCreate;
    }
    const blob = blobs.get(url);
    if (!blob) {
      throw new Error('unknown object URL ' + url);
    }
    this.source = readBlob(blob);
    FakeWorker.instances.push(this);
  }

  terminate() {
    this.terminated = true;
  }

  postMessage(data: any, buffers: ArrayBuffer[]) {
    this.received = transfer(data, buffers);
    this.pending = async () => {
      if (this.mode == 'error') {
        this.onerror?.({message: 'boom'});
        return;
      }
      const src = await this.source;
      // under coverage instrumentation the source calls istanbul's counter function: point it at
      // the global coverage data for heightGrid.ts so the script still runs (and is counted)
      const covNames = [...new Set(src.match(/\bcov_[A-Za-z0-9_]+(?=\(\))/g) ?? [])];
      const coverage = (globalThis as any).__coverage__ ?? {};
      const key = Object.keys(coverage).find(k => k.replace(/\\/g, '/').endsWith('toolpath/heightGrid.ts'));
      const covFns = covNames.map(() => () => coverage[key!]);
      const self: any = {
        postMessage: (r: any, transferList: ArrayBuffer[]) => {
          this.onmessage?.({data: transfer(r, transferList)});
        },
      };
      new Function('self', ...covNames, src)(self, ...covFns);
      self.onmessage({data: this.received});
    };
    if (this.mode == 'run' || this.mode == 'error') {
      setTimeout(() => this.release(), 0);
    }
  }

  /** Delivers the (held) message. */
  release(): Promise<void> {
    const p = this.pending!;
    this.pending = undefined;
    return p();
  }
}

const blobs = new Map<string, Blob>();
let urlCount = 0;
const createObjectURL = jest.fn((blob: Blob) => {
  const url = `blob:fake/${++urlCount}`;
  blobs.set(url, blob);
  return url;
});
const revokeObjectURL = jest.fn((url: string) => {
  blobs.delete(url);
});

const g = globalThis as any;
const saved = {Worker: g.Worker, create: (URL as any).createObjectURL, revoke: (URL as any).revokeObjectURL};

beforeEach(() => {
  g.Worker = FakeWorker;
  (URL as any).createObjectURL = createObjectURL;
  (URL as any).revokeObjectURL = revokeObjectURL;
  FakeWorker.mode = 'run';
  FakeWorker.throwOnCreate = undefined;
  FakeWorker.instances = [];
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  if (saved.Worker === undefined) {
    delete g.Worker;
  } else {
    g.Worker = saved.Worker;
  }
  (URL as any).createObjectURL = saved.create;
  (URL as any).revokeObjectURL = saved.revoke;
  jest.restoreAllMocks();
});

function expectSameMesh(actual: { positions: Float32Array, normals?: Float32Array, colors: Float32Array, index?: Uint32Array, volume: number },
                        expected: ReturnType<typeof computeHeightGrid>) {
  expect(actual.positions.length).toBeGreaterThan(0);
  expect(Array.from(actual.positions)).toEqual(Array.from(expected.positions));
  expect(Array.from(actual.normals!)).toEqual(Array.from(expected.normals));
  expect(Array.from(actual.colors)).toEqual(Array.from(expected.colors));
  expect(Array.from(actual.index!)).toEqual(Array.from(expected.index));
  expect(actual.volume).toBeCloseTo(expected.volume, 6);
}

describe('simulateGrid in a Web Worker', () => {
  test('runs the self-contained computeHeightGrid source in the worker, same result as the main thread', async () => {
    const m = model();
    const mesh = await simulateGrid(m, STOCK);
    const expected = mainThread(m, STOCK);
    expectSameMesh(mesh, expected);
    expect(mesh.removedVolume).toBeCloseTo(stockVolume(STOCK) - expected.volume, 6);
    expect(mesh.levels).toBe(0);
    expect(mesh.legend).toEqual([]);
    expect(mesh.warnings).toEqual([]);
    expect(mesh.millis).toBeGreaterThanOrEqual(0);
    expect(console.warn).not.toHaveBeenCalled();

    // one worker, created from a JavaScript blob; the URL is revoked and the worker terminated
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    const blob = createObjectURL.mock.calls[0][0];
    expect(blob.type).toBe('text/javascript');
    const src = await readBlob(blob);
    expect(src).toContain('const computeHeightGrid = (');
    expect(src).toContain('self.onmessage');
    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0];
    expect(worker.url).toBe(createObjectURL.mock.results[0].value);
    expect(revokeObjectURL).toHaveBeenCalledWith(worker.url);
    expect(worker.terminated).toBe(true);
    // the worker received the grid input
    expect(worker.received.nx).toBe(buildGridInput(m, STOCK).input.nx);
    expect(worker.received.segs.length).toBe(buildGridInput(m, STOCK).input.segs.length);
  });

  test('[R167] [R160] the worker reports progress and returns the per-move loads', async () => {
    const m = model();
    const progress: number[] = [];
    const mesh = await simulateGrid(m, STOCK, {onProgress: f => progress.push(f)});
    expect(progress.length).toBeGreaterThan(1);
    expect(progress[0]).toBe(0);
    expect(progress[progress.length - 1]).toBe(1);
    expect([...progress].sort((a, b) => a - b)).toEqual(progress);
    expect(mesh.load!.volume).toHaveLength(m.moves.length);
    expect(mesh.load!.volume.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
  });

  test('round stock and warnings pass through the worker', async () => {
    const round: StockBox = {x0: -2, y0: -2, x1: 2, y1: 2, top: 0, bottom: -1, round: true};
    const m = buildModel('(TOOL T1 D=1)\nG0 X0 Y0\nG1 Z-1.5\nG0 X1\n', origin());
    const mesh = await simulateGrid(m, round);
    expectSameMesh(mesh, mainThread(m, round));
    expect(mesh.warnings).toHaveLength(2);
    expect(mesh.removedVolume).toBeCloseTo(stockVolume(round) - mesh.volume, 6);
  });

  test('falls back to the main thread when the Worker cannot be created', async () => {
    FakeWorker.throwOnCreate = new Error('workers disabled');
    const m = model();
    const mesh = await simulateGrid(m, STOCK);
    expectSameMesh(mesh, mainThread(m, STOCK));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('main thread'), FakeWorker.throwOnCreate);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith(createObjectURL.mock.results[0].value);
  });

  test('falls back to the main thread when the worker fails, with fresh buffers (the old ones were transferred)', async () => {
    FakeWorker.mode = 'error';
    const m = model();
    const mesh = await simulateGrid(m, STOCK);
    expectSameMesh(mesh, mainThread(m, STOCK));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('main thread'), {message: 'boom'});
    const worker = FakeWorker.instances[0];
    expect(worker.terminated).toBe(true);
    expect(revokeObjectURL).toHaveBeenCalledWith(worker.url);
  });

  test('without Worker support the simulation runs on the main thread', async () => {
    delete g.Worker;
    const m = model();
    const mesh = await simulateGrid(m, STOCK);
    expectSameMesh(mesh, mainThread(m, STOCK));
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  test('a newer request terminates the running worker', async () => {
    FakeWorker.mode = 'hold';
    const m = model();
    const first = simulateGrid(m, STOCK);
    const second = simulateGrid(m, STOCK);
    const [w1, w2] = FakeWorker.instances;
    expect(w1.terminated).toBe(true);
    expect(w2.terminated).toBe(false);

    // the first worker's answer was already on its way: it still resolves, but must not
    // forget that the second worker is the active one
    await w1.release();
    expectSameMesh(await first, mainThread(m, STOCK));
    expect(w2.terminated).toBe(false);
    const third = simulateGrid(m, STOCK);
    const w3 = FakeWorker.instances[2];
    expect(w2.terminated).toBe(true);

    await w2.release();
    await w3.release();
    expectSameMesh(await second, mainThread(m, STOCK));
    expectSameMesh(await third, mainThread(m, STOCK));
    expect(revokeObjectURL).toHaveBeenCalledTimes(3);

    // after the last one finished there is no active worker left to terminate
    FakeWorker.mode = 'run';
    await simulateGrid(m, STOCK);
    expect(FakeWorker.instances[3].terminated).toBe(true);
  });
});

describe('height grid leftovers', () => {
  test('grid cell size: as fine as the cell budget allows, between 0.05 mm and MAX_GRID_CELL', () => {
    expect(gridCellSize({x0: 0, y0: 0, x1: 10, y1: 10, top: 0, bottom: -1})).toBe(0.05);
    expect(gridCellSize({x0: 0, y0: 0, x1: 5000, y1: 5000, top: 0, bottom: -1})).toBe(MAX_GRID_CELL);
    const mid = gridCellSize({x0: 0, y0: 0, x1: 300, y1: 200, top: 0, bottom: -1});
    expect(mid).toBeCloseTo(Math.sqrt(300 * 200 / 1_500_000), 9);
    // the default cell of buildGridInput
    const {input} = buildGridInput(model(), STOCK);
    expect(input.cell).toBe(gridCellSize(STOCK));
    expect(input.nx).toBe(Math.round(4 / input.cell) + 1);
  });

  test('arcs are split into chords that follow the circle', () => {
    // full-depth quarter arc of radius 10 around (20, 10), from (30, 10) to (20, 20)
    const m = buildModel('(TOOL T1 D=2)\nG0 X30 Y10\nG1 Z-1\nG3 X20 Y20 I-10 J0\n', origin());
    const {input} = buildGridInput(m, BIG, 0.1);
    const nseg = input.segs.length / 6;
    expect(nseg).toBeGreaterThan(5);
    expect(input.tools.length).toBe(3 * nseg);
    // the chords connect: plunge first, then the arc starting at (30, 10) and ending at (20, 20)
    const arcStart = 1;
    expect(input.segs[6 * arcStart]).toBeCloseTo(30, 4);
    expect(input.segs[6 * arcStart + 1]).toBeCloseTo(10, 4);
    expect(input.segs[6 * (nseg - 1) + 3]).toBeCloseTo(20, 4);
    expect(input.segs[6 * (nseg - 1) + 4]).toBeCloseTo(20, 4);
    for (let s = arcStart; s < nseg; s++) {
      expect(Math.hypot(input.segs[6 * s + 3] - 20, input.segs[6 * s + 4] - 10)).toBeCloseTo(10, 3);
      if (s > arcStart) {
        expect(input.segs[6 * s]).toBe(input.segs[6 * (s - 1) + 3]);
      }
    }
    // and the cut follows the arc (45 degrees along it), not the straight line between its ends
    const out = computeHeightGrid(input);
    const at = (x: number, y: number) =>
        out.positions[3 * (Math.round(y / 0.1) * input.nx + Math.round(x / 0.1)) + 2];
    expect(at(20 + 10 * Math.SQRT1_2, 10 + 10 * Math.SQRT1_2)).toBeCloseTo(-1, 4);
    expect(at(25, 15)).toBeCloseTo(0, 4);  // midpoint of the chord: uncut
  });

  test('tiny arcs use a coarse fixed step', () => {
    const m = buildModel('(TOOL T1 D=1)\nG0 X20.005 Y10\nG1 Z-1\nG2 X20.005 Y10 I-0.005 J0\n', origin());
    const {input} = buildGridInput(m, BIG, 0.1);
    // radius 0.005 < tolerance: 45 degree steps, 8 chords for the full circle (+ the plunge)
    expect(input.segs.length / 6).toBe(9);
  });

  test('a single rapid plunge into the stock is warned about (singular)', () => {
    const m = buildModel('(TOOL T1 D=6)\nG0 X10 Y10 Z5\nG0 Z-1\n', origin());
    expect(buildGridInput(m, BIG, 0.5).warnings).toEqual(['1 rapid move (G0) cut into the stock']);
    const two = buildModel('(TOOL T1 D=6)\nG0 X10 Y10 Z5\nG0 Z-1\nG0 X20\n', origin());
    expect(buildGridInput(two, BIG, 0.5).warnings).toEqual(['2 rapid moves (G0) cut into the stock']);
    // rapid retracts and rapids above the stock are fine
    const ok = buildModel('(TOOL T1 D=6)\nG0 X10 Y10 Z5\nG1 Z-1\nG0 Z5\nG0 X20\n', origin());
    expect(buildGridInput(ok, BIG, 0.5).warnings).toEqual([]);
  });

  test('flat end mill ramping up: the deepest point is the start of the reachable part', () => {
    const m = buildModel('(TOOL T1 D=6)\nG0 X10 Y10\nG1 Z-4\nX30 Z0\n', origin());
    const {input} = buildGridInput(m, BIG, 0.1);
    const out = computeHeightGrid(input);
    const at = (x: number, y: number) => out.positions[3 * (Math.round(y / 0.1) * input.nx + Math.round(x / 0.1)) + 2];
    // the cell at x=20 is reached by the tool centre from x=17 (z = -2.6) to x=23
    expect(at(20, 10)).toBeCloseTo(-4 + 4 * 7 / 20, 2);
  });

  test('V bit on a ramp steeper than its flank: the deepest point is the end of the move', () => {
    const colors = {top: [1, 1, 1], side: [1, 1, 1], wall: [1, 1, 1], floorShallow: [1, 1, 1], floorDeep: [1, 1, 1]};
    // 90 degree V (k = 1), dropping 3 mm over 1 mm
    for (const [ax, bx, z0, z1] of [[10, 11, 0, -3], [11, 10, -3, 0]]) {
      const out = computeHeightGrid({
        x0: 0, y0: 0, nx: 41, ny: 41, cell: 0.5, top: 0, bottom: -10,
        segs: new Float32Array([ax, 10, z0, bx, 10, z1]), tools: new Float32Array([3, 2, 1]), colors,
      });
      const at = (x: number, y: number) => out.positions[3 * (Math.round(y / 0.5) * 41 + Math.round(x / 0.5)) + 2];
      expect(at(11, 10)).toBeCloseTo(-3, 5);
      expect(at(11.5, 10)).toBeCloseTo(-2.5, 5);
      expect(at(12, 11)).toBeCloseTo(-3 + Math.SQRT2, 5);
      expect(at(9.5, 10)).toBeCloseTo(-1.5, 5);
    }
  });

  test('a bull nose tool without a corner radius cuts like a flat end mill', () => {
    const real = buildModel('(TOOL T1 D=6)\nG0 X10 Y10\nG1 Z-2\nX30\n', origin());
    const bull = {moves: real.moves.map(m => ({...m, tool: {...m.tool, shape: 'bull', cornerRadius: undefined}}))} as any;
    const {input} = buildGridInput(bull, BIG, 0.5);
    expect(Array.from(input.tools.slice(0, 3))).toEqual([3, 3, 0]);
    const flat = computeHeightGrid(buildGridInput(real, BIG, 0.5).input);
    expect(Array.from(computeHeightGrid(input).positions)).toEqual(Array.from(flat.positions));
  });

  test('cuts only outside round stock: no depth, and colours stay finite', () => {
    const round: StockBox = {x0: -10, y0: -10, x1: 10, y1: 10, top: 0, bottom: -4, round: true};
    const m = buildModel('(TOOL T1 D=1)\nG0 X9.8 Y9.8\nG1 Z-1\n', origin());
    const {input} = buildGridInput(m, round, 0.25);
    const out = computeHeightGrid(input);
    expect(out.maxDepth).toBe(0);
    expect(out.volume).toBeCloseTo(computeHeightGrid(buildGridInput(buildModel('G0 X0\n', origin()), round, 0.25).input).volume, 6);
    expect(Array.from(out.colors).every(Number.isFinite)).toBe(true);
    // the cut corner node is coloured as cut (not the stock top colour), using a depth scale of 1 mm
    const corner = input.nx * input.ny - 1;
    expect(out.positions[3 * corner + 2]).toBeCloseTo(-1, 5);
    expect(Array.from(out.colors.slice(3 * corner, 3 * corner + 3))).not.toEqual(input.colors.top.map(Math.fround));
  });

  test('segments above the stock or with no tool radius cut nothing', () => {
    const colors = {top: [1, 1, 1], side: [1, 1, 1], wall: [1, 1, 1], floorShallow: [1, 1, 1], floorDeep: [1, 1, 1]};
    const out = computeHeightGrid({
      x0: 0, y0: 0, nx: 21, ny: 21, cell: 1, top: 0, bottom: -10,
      segs: new Float32Array([5, 5, 1, 15, 15, -5, 5, 5, 2, 15, 5, 2]),
      tools: new Float32Array([0, 0, 0, 3, 0, 0]),
      colors,
    });
    expect(out.maxDepth).toBe(0);
    expect(out.volume).toBeCloseTo(21 * 21 * 10, 6);  // one cell per grid node
  });

  test('round stock without a hole: a bottom disc around the centre', () => {
    const round: StockBox = {x0: -10, y0: -10, x1: 10, y1: 10, top: 0, bottom: -4, round: true};
    const {input} = buildGridInput(buildModel('(TOOL T1 D=6)\nG0 X50 Y50\n', origin()), round, 0.25);
    expect(input.radius).toBe(10);
    expect(input.innerRadius).toBe(0);
    const out = computeHeightGrid(input);
    expect(out.volume).toBeCloseTo(Math.PI * 100 * 4, -1);
    const nTop = input.nx * input.ny;
    const nRim = Math.max(64, Math.ceil(2 * Math.PI * 10 / 0.25));
    // the centre vertex of the bottom disc follows the two rings of the wall
    const center = nTop + 2 * nRim;
    expect(Array.from(out.positions.slice(3 * center, 3 * center + 3))).toEqual([0, 0, -4]);
    expect(out.normals[3 * center + 2]).toBe(-1);
    // the bottom ring lies on the rim, facing down
    for (let k = 0; k < nRim; k += 17) {
      const v = center + 1 + k;
      expect(Math.hypot(out.positions[3 * v], out.positions[3 * v + 1])).toBeCloseTo(10, 4);
      expect(out.positions[3 * v + 2]).toBe(-4);
      expect(out.normals[3 * v + 2]).toBe(-1);
    }
    // the indexes end at the last ring vertex (the buffers are sized for a tube, the rest is unused),
    // and the disc triangles all touch the centre
    const nVert = out.positions.length / 3;
    expect(nVert).toBeGreaterThanOrEqual(center + 1 + nRim);
    expect(Math.max(...Array.from(out.index))).toBe(center + nRim);
    const disc = out.index.slice(out.index.length - 3 * nRim);
    for (let t = 0; t < nRim; t++) {
      expect(disc[3 * t]).toBe(center);
    }
    // no top-surface vertex outside the rim
    for (let v = 0; v < nTop; v++) {
      expect(Math.hypot(out.positions[3 * v], out.positions[3 * v + 1])).toBeLessThanOrEqual(10 + 1e-4);
    }
  });
});
