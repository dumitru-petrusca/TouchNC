jest.mock('../../http/http', () => ({
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
}));

import * as fs from 'fs';
import * as path from 'path';
import '../ui';
import '../icons';
import '../button';
import {buildStepModel, OcctResult, StepModel} from '../../step/stepModel';
import {sendCommandAndGetStatus} from '../../http/http';
import {processMachineState} from '../../machine/machine';
import {clearWorkZeroProbed, isWorkZeroProbed, missingProbedWorkZeroAxes} from '../../machine/workZeroProbe';
import {currentModal} from '../../machine/modal';
import {processTools, replaceTools, setCurrentToolOffset, tools} from '../../machine/tools';
import {messages} from '../../messages/messages';
import {closeModal, getActiveModal} from '../../dialog/modaldlg';
import {CamSetup, defaultSetup, defaultStock, Vec3} from '../../cam/camSetup';
import {publishActiveCamSetup} from '../../cam/activeCamSetup';
import {buildProbePlan, ProbePlaneStep} from '../../cam/originProbe';
import {fitProbeStep, originWords, solveProbedOrigin} from './setupOriginMath';
import {CenterPanel, CenterStore} from './centerPanel';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

let rounded: StepModel;
beforeAll(async () => {
  const occt = await occtImportJs();
  rounded = buildStepModel(occt.ReadStepFile(
      new Uint8Array(fs.readFileSync(path.join(__dirname, '../../step/testdata/rounded-cube.step'))),
      {linearUnit: 'millimeter'}), 'rounded-cube.step', 'local');
});

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function threePlanes(name = 'Setup 1', edit?: (s: CamSetup) => void): CamSetup {
  const s = defaultSetup(name);
  edit?.(s);
  s.originRefs = {refs: [
    {axes: ['X'], kind: 'face', id: 7}, {axes: ['Y'], kind: 'face', id: 2}, {axes: ['Z'], kind: 'face', id: 6},
  ]};
  return s;
}

/** A touch (tip bottom, machine) on a plane with outward normal `n` through surface point `s` (work). */
function touchOnPlane(s: Vec3, n: Vec3, r: number, origin: Vec3): Vec3 {
  return add(add(add(s, scale(n, r)), [0, 0, -r]), origin);
}

describe('[R186] [R187] Setup origin probing math', () => {
  const O: Vec3 = [100, 50, -20];

  test('[E129] [R186] tilted faces fitted from 2 touches give the origin and the measured slope', () => {
    const plan = buildProbePlan(threePlanes('Setup 1', s => { s.tilt = {axis: 'Y', deg: 10}; }), rounded, defaultStock());
    expect(plan.error).toBeUndefined();
    const r = 1;
    const touches = plan.steps.map(st => {
      const p = st as ProbePlaneStep;
      const pts = p.aligned ? p.suggested.slice(0, 1) : p.suggested.slice(0, 2);
      return pts.map(s => touchOnPlane(s, p.normal, r, O));
    });
    expect(touches.map(t => t.length)).toEqual([2, 1, 2]);
    const res = solveProbedOrigin(plan, touches, 2 * r);
    expect(res.ok).toBe(true);
    res.origin!.forEach((v, k) => expect(v).toBeCloseTo(O[k], 6));
    expect(res.fits[2].slopeDeg).toBeCloseTo(10, 6);
    expect(res.fits[2].cadSlopeDeg).toBeCloseTo(10, 6);
    expect(res.fits[2].warnings).toEqual([]);

    // the top face clamped 0.5° steeper: slope 10.50° with a deviation warning
    const top = plan.steps[2] as ProbePlaneStep;
    const t = 0.5 * Math.PI / 180;
    const n2: Vec3 = [top.normal[0] * Math.cos(t) + top.normal[2] * Math.sin(t), top.normal[1], -top.normal[0] * Math.sin(t) + top.normal[2] * Math.cos(t)];
    const onTilted = top.suggested.slice(0, 2).map(s => sub(s, scale(n2, dot(sub(s, top.point), n2))));
    const fit = fitProbeStep(top, onTilted.map(s => touchOnPlane(s, n2, r, O)), 2 * r);
    expect(fit.ok).toBe(true);
    expect(fit.slopeDeg).toBeCloseTo(10.5, 4);
    expect(fit.angleDevDeg).toBeCloseTo(0.5, 4);
    expect(fit.warnings[0]).toMatch(/0\.50° off CAD/);

    // too few or bunched touches are refused
    expect(fitProbeStep(top, [touches[2][0]], 2).ok).toBe(false);
    expect(fitProbeStep(top, [touches[2][0], add(touches[2][0], [0, 0.3, 0])], 2).error).toMatch(/Spread the touches/);
  });

  test('[R186] 3 touches on a tilted face fit a least-squares plane', () => {
    const plan = buildProbePlan(threePlanes('Setup 1', s => { s.tilt = {axis: 'X', deg: 15}; }), rounded, defaultStock());
    const top = plan.steps[2] as ProbePlaneStep;
    expect(top.aligned).toBe(false);
    const fit = fitProbeStep(top, top.suggested.map(s => touchOnPlane(s, top.normal, 1.5, O)), 3);
    expect(fit.ok).toBe(true);
    expect(fit.angleDevDeg!).toBeLessThan(1e-6);
    expect(fit.slopeDeg).toBeCloseTo(15, 6);
    expect(dot(sub(fit.anchor!, O), top.normal)).toBeCloseTo(dot(top.point, top.normal), 6);
  });

  test('[R186] a hole or boss is fitted like ID/OD and fixes the axes across it', () => {
    const s = defaultSetup();
    s.originRefs = {refs: [{axes: ['X', 'Z'], kind: 'face', id: 3}, {axes: ['Y'], kind: 'face', id: 2}]};
    const plan = buildProbePlan(s, rounded, defaultStock());
    const arc = plan.steps[0];
    expect(arc.kind == 'circle' && arc.mode).toBe('od');
    if (arc.kind != 'circle') return;
    const r = 1;
    // tip centres at R + r from the axis (boss), tip bottom = centre − r·Z
    const arcTouches = arc.suggested.map(p => {
      const radial = sub(p, add(arc.center, scale(arc.axis, dot(sub(p, arc.center), arc.axis))));
      const dir = scale(radial, 1 / Math.hypot(...radial));
      return add(add(add(p, scale(dir, r)), [0, 0, -r]), O);
    });
    const wall = plan.steps[1] as ProbePlaneStep;
    const res = solveProbedOrigin(plan, [arcTouches, [touchOnPlane(wall.suggested[0], wall.normal, r, O)]], 2 * r);
    expect(res.ok).toBe(true);
    res.origin!.forEach((v, k) => expect(v).toBeCloseTo(O[k], 6));
    expect(res.fits[0].diameter).toBeCloseTo(10, 4);
    expect(res.fits[0].fitMaxErr).toBeCloseTo(0, 6);
  });

  test('[R187] the stock-box origin is probed from the stock sides and top', () => {
    const plan = buildProbePlan(defaultSetup(), rounded, defaultStock());
    const touches = plan.steps.map(st => {
      const p = st as ProbePlaneStep;
      return [touchOnPlane(p.suggested[0], p.normal, 1, O)];
    });
    const res = solveProbedOrigin(plan, touches, 2);
    expect(res.ok).toBe(true);
    res.origin!.forEach((v, k) => expect(v).toBeCloseTo(O[k], 6));
  });

  test('[R187] [R272] the G10 L20 axis words put the work origin at the solved origin', () => {
    expect(originWords([100, 50, -20], [120, 80, 10], v => String(v))).toBe('X20 Y30 Z30');
    expect(originWords([0, 0, 0], [1, 2, 3], v => String(v))).toBe('X1 Y2 Z3');
  });
});

describe('[U85] [R186] [R187] Setup origin mode UI', () => {
  let store: CenterStore;
  let panel: CenterPanel;
  const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);

  beforeEach(() => {
    document.body.innerHTML = '';
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    clearWorkZeroProbed();
    currentModal.units = 'G21';
    currentModal.wcs = 'G54';
    store = {centerTipDia: 2, centerMode: 'id'};
    const noop = () => undefined;
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: noop, fillRect: noop, strokeRect: noop, beginPath: noop, closePath: noop, moveTo: noop,
      lineTo: noop, arc: noop, stroke: noop, fill: noop, setLineDash: noop, fillText: noop, rect: noop,
      save: noop, restore: noop, measureText: (t: string) => ({width: t.length * 8}),
    } as any);
    panel = new CenterPanel(store, jest.fn());
    const holder = document.createElement('div');
    Object.defineProperty(holder, 'clientWidth', {value: 400});
    Object.defineProperty(holder, 'clientHeight', {value: 300});
    holder.appendChild(panel.canvas);
    document.body.append(holder, panel.setup);
    panel.setVisible(true);
  });

  afterEach(() => {
    while (getActiveModal() != null) closeModal();
    publishActiveCamSetup(undefined);
    currentModal.wcs = 'G54';
    jest.restoreAllMocks();
  });

  const at = (x: number, y: number, z: number, state = 'Idle') => {
    processMachineState(`<${state}|MPos:${x},${y},${z}|FS:0,0|WCO:0,0,0>`);
    panel.refreshLive();
  };
  const click = (id: string) => (document.getElementById(id) as HTMLButtonElement).click();
  const yes = () => (Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'Yes') as HTMLButtonElement).click();
  const no = () => (Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'No') as HTMLButtonElement).click();

  test('[E130] [R187] [R272] [M27] probes the active CAM setup and writes G54 only after Yes', () => {
    click('center-cat-setup');
    expect(store.centerSetupOrigin).toBe(true);
    expect(document.getElementById('setup-origin')!.textContent).toContain('Open the model in the CAM tab');

    publishActiveCamSetup({model: rounded, setup: threePlanes('Setup 2'), stock: defaultStock()});
    expect(document.getElementById('setup-origin-header')!.textContent).toContain('Setup 2 \u00b7 rounded-cube.step');
    const steps = document.getElementById('setup-origin-steps')!.textContent!;
    expect(steps).toContain('1. Face #7: 1 touch');
    expect(steps).toContain('3. Face #6: 1 touch');
    const write = document.getElementById('setup-origin-write') as HTMLButtonElement;
    expect(write.textContent).toContain('Set G54');
    expect(write.disabled).toBe(true);

    at(99, 55, -25); click('setup-origin-record');
    at(102.5, 49, -25); click('setup-origin-record');
    at(102.5, 55, -20); click('setup-origin-record');
    expect(document.getElementById('setup-origin-result')!.textContent).toContain('X100.00 Y50.00 Z-20.00');

    // not Idle: disabled, and the action does nothing
    at(120, 80, 10, 'Run');
    expect(write.disabled).toBe(true);
    write.click();
    expect(getActiveModal()).toBeFalsy();

    at(120, 80, 10);
    expect(write.disabled).toBe(false);
    write.click();
    expect(document.body.textContent).toContain('Set G54 origin for Setup 2 to machine X100.00 Y50.00 Z-20.00? This overwrites the G54 work offset.');
    no();
    expect(sent()).toEqual([]);

    write.click();
    // the machine started moving while the dialog was open: nothing is sent
    processMachineState('<Jog|MPos:120,80,10|FS:0,0|WCO:0,0,0>');
    yes();
    expect(sent()).toEqual([]);

    at(120, 80, 10);
    write.click();
    yes();
    expect(sent()).toEqual(['G10 L20 P1 X20 Y30 Z30']);

    // another work offset active (from $G): G54 is selected first, then written
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    currentModal.wcs = 'G55';
    write.click();
    expect(document.body.textContent).toContain('This overwrites the G54 work offset.');
    yes();
    expect(sent()).toEqual(['G54', 'G10 L20 P1 X20 Y30 Z30']);
  });

  test('[R186] touches are cleared when the setup\'s steps change; other categories leave the mode', () => {
    click('center-cat-setup');
    publishActiveCamSetup({model: rounded, setup: threePlanes(), stock: defaultStock()});
    at(99, 55, -25); click('setup-origin-record');
    expect(document.getElementById('setup-origin-steps')!.textContent).toContain('1/1');
    // same steps (a new object after an unrelated edit): touches kept
    publishActiveCamSetup({model: rounded, setup: threePlanes(), stock: {...defaultStock(), marginTopMm: 1}});
    expect(document.getElementById('setup-origin-steps')!.textContent).toContain('1/1');
    // different references: cleared
    const other = defaultSetup();
    publishActiveCamSetup({model: rounded, setup: other, stock: defaultStock()});
    expect(document.getElementById('setup-origin-steps')!.textContent).not.toContain('1/1');
    expect(document.getElementById('setup-origin-steps')!.textContent).toContain('Stock left side');

    const bottom = defaultSetup();
    bottom.originZ = 'stock-bottom';
    publishActiveCamSetup({model: rounded, setup: bottom, stock: defaultStock()});
    expect(document.getElementById('setup-origin-steps')!.textContent).toMatch(/stock bottom cannot be probed/);
    expect((document.getElementById('setup-origin-record') as HTMLButtonElement).disabled).toBe(true);

    click('center-cat-center');
    expect(store.centerSetupOrigin).toBe(false);
    expect(document.getElementById('setup-origin')!.style.display).toBe('none');
    expect(document.getElementById('center-record')!.parentElement!.style.display).toBe('');
  });

  test('[R299] [R187] confirming Set G54 records X, Y, Z work-zero evidence on success and not on cancel or failure', async () => {
    const flush = () => Promise.resolve().then(() => Promise.resolve());
    click('center-cat-setup');
    publishActiveCamSetup({model: rounded, setup: threePlanes('Setup 2'), stock: defaultStock()});
    at(99, 55, -25); click('setup-origin-record');
    at(102.5, 49, -25); click('setup-origin-record');
    at(102.5, 55, -20); click('setup-origin-record');

    at(120, 80, 10);
    const write = document.getElementById('setup-origin-write') as HTMLButtonElement;

    // Cancel -> nothing recorded
    write.click();
    no();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);

    // Failed G10 write -> nothing recorded
    (sendCommandAndGetStatus as jest.Mock).mockRejectedValueOnce(new Error('error:9'));
    write.click();
    yes();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);

    // Successful G10 write -> X, Y, Z all recorded
    write.click();
    yes();
    await flush();
    expect(isWorkZeroProbed()).toBe(true);
    expect(missingProbedWorkZeroAxes()).toEqual([]);
  });

  test('[E283] [E284] [R300] [R187] [R299] [M75] Set G54 requires T<ref> (sending G43.1 Z0 before G10 L20) and blocks non-ref tools without recording probed axes', async () => {
    const flush = () => Promise.resolve().then(() => Promise.resolve());
    const errSpy = jest.spyOn(messages, 'error').mockImplementation(() => {});
    try {
      replaceTools([]);
      for (let n = 1; n <= 15; n++) {
        tools[n].name = '--';
        tools[n].offset = 0;
      }
      processTools('[TOOLS:1,ref,0;4,6mm flat,0;5,3mm ball,0]');
      currentModal.tool = 1;
      await setCurrentToolOffset(-50);
      currentModal.tool = 4;
      await setCurrentToolOffset(-70);  // -20 mm

      click('center-cat-setup');
      publishActiveCamSetup({model: rounded, setup: threePlanes('Setup 2'), stock: defaultStock()});
      at(99, 55, -25); click('setup-origin-record');
      at(102.5, 49, -25); click('setup-origin-record');
      at(102.5, 55, -20); click('setup-origin-record');
      at(120, 80, 10);
      const write = document.getElementById('setup-origin-write') as HTMLButtonElement;

      // Non-ref T4 (even though measured): blocked with [M75], sends nothing, leaves X/Y/Z unprobed
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      clearWorkZeroProbed();
      write.click();
      yes();
      await flush();
      const expectedMsg = 'Cannot zero Z with T4 selected. Load reference tool T1 to zero Z.';
      expect(sent()).toEqual([]);
      expect(errSpy).toHaveBeenCalledWith(expectedMsg);
      expect(document.body.textContent).toContain(expectedMsg);
      expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);
      while (getActiveModal() != null) closeModal();

      // Reference T1: sends G43.1 Z0 before G10 L20 P1 X20 Y30 Z30 and marks X, Y, Z probed
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      currentModal.tool = 1;
      write.click();
      yes();
      await flush();
      expect(sent()).toEqual(['G43.1 Z0', 'G10 L20 P1 X20 Y30 Z30']);
      expect(isWorkZeroProbed()).toBe(true);
    } finally {
      errSpy.mockRestore();
      replaceTools([]);
      currentModal.tool = 0;
      localStorage.clear();
    }
  });
});
