jest.mock('../../http/http', () => ({
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
}));

import '../ui';
import '../icons';
import '../button';
import {sendCommandAndGetStatus} from '../../http/http';
import {processMachineState} from '../../machine/machine';
import {clearWorkZeroProbed, isWorkZeroProbed, missingProbedWorkZeroAxes} from '../../machine/workZeroProbe';
import {currentModal} from '../../machine/modal';
import {clearTool, processTools, replaceTools, setCurrentToolOffset, setToolParams, tools} from '../../machine/tools';
import {messages} from '../../messages/messages';
import {closeModal, getActiveModal} from '../../dialog/modaldlg';
import {DEFAULT_TIP_DIA_MM, fitCenter} from './centerMath';
import {CenterPanel, CenterStore} from './centerPanel';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);

function mockCanvasCtx() {
  const noop = () => undefined;
  return {
    canvas: {clientWidth: 400, clientHeight: 300},
    save: noop,
    restore: noop,
    setTransform: noop,
    fillRect: noop,
    strokeRect: noop,
    rect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    stroke: noop,
    fill: noop,
    setLineDash: noop,
    fillText: noop,
    strokeText: noop,
    measureText: (t: string) => ({width: t.length * 8}),
  };
}

describe('[R173] fitCenter pure geometry', () => {
  test('ID / OD require 3+ points; Inside / Outside require 2+ points; Edge modes require 1+ point', () => {
    expect(fitCenter([], 2.54, 'id')).toEqual({kind: 'need-points', mode: 'id', count: 0, needed: 3});
    expect(fitCenter([{x: 0, y: 0}], 2.54, 'od')).toEqual({kind: 'need-points', mode: 'od', count: 1, needed: 3});
    expect(fitCenter([{x: 0, y: 0}], 2.54, 'inside')).toEqual({kind: 'need-points', mode: 'inside', count: 1, needed: 2});
    expect(fitCenter([{x: 0, y: 0}], 2.54, 'outside')).toEqual({kind: 'need-points', mode: 'outside', count: 1, needed: 2});
    expect(fitCenter([], 2.54, 'edge-x+')).toEqual({kind: 'need-points', mode: 'edge-x+', count: 0, needed: 1});
  });

  test('4 single-edge modes offset by ±Tip Ø / 2 and average multiple touches with spread', () => {
    // 0.1" (2.54 mm) tip -> R = 1.27 mm
    const xp = fitCenter([{x: 10, y: 5}], DEFAULT_TIP_DIA_MM, 'edge-x+');
    expect(xp).toMatchObject({kind: 'edge', axis: 'x', materialSign: 1, spread: 0});
    if (xp.kind == 'edge') expect(xp.position).toBeCloseTo(11.27, 5);

    const xm = fitCenter([{x: 10, y: 5}], DEFAULT_TIP_DIA_MM, 'edge-x-');
    expect(xm).toMatchObject({kind: 'edge', axis: 'x', materialSign: -1, spread: 0});
    if (xm.kind == 'edge') expect(xm.position).toBeCloseTo(8.73, 5);

    const yp = fitCenter([{x: 2, y: 20}, {x: 15, y: 20.02}], DEFAULT_TIP_DIA_MM, 'edge-y+');
    expect(yp).toMatchObject({kind: 'edge', axis: 'y', materialSign: 1});
    if (yp.kind == 'edge') {
      expect(yp.position).toBeCloseTo(21.28, 5);
      expect(yp.spread).toBeCloseTo(0.02, 5);
    }

    const ym = fitCenter([{x: 2, y: 20}], DEFAULT_TIP_DIA_MM, 'edge-y-');
    expect(ym).toMatchObject({kind: 'edge', axis: 'y', materialSign: -1});
    if (ym.kind == 'edge') expect(ym.position).toBeCloseTo(18.73, 5);
  });

  test('4 corner modes automatically assign X/Y walls regardless of touch order', () => {
    // Part BL corner at (10, 20), Tip Ø = 2.54 mm (R = 1.27 mm)
    // Left wall touch at (8.73, 28), Front wall touch at (18, 18.73) — test both orders
    const bl1 = fitCenter([{x: 8.73, y: 28}, {x: 18, y: 18.73}], DEFAULT_TIP_DIA_MM, 'corner-bl');
    const bl2 = fitCenter([{x: 18, y: 18.73}, {x: 8.73, y: 28}], DEFAULT_TIP_DIA_MM, 'corner-bl');
    for (const c of [bl1, bl2]) {
      expect(c).toMatchObject({kind: 'corner', sx: 1, sy: 1, ambiguous: false});
      if (c.kind == 'corner') {
        expect(c.cornerX).toBeCloseTo(10, 5);
        expect(c.cornerY).toBeCloseTo(20, 5);
      }
    }

    // Part TR corner at (50, 40): right wall touch at (51.27, 32), back wall touch at (42, 41.27)
    const tr = fitCenter([{x: 51.27, y: 32}, {x: 42, y: 41.27}], DEFAULT_TIP_DIA_MM, 'corner-tr');
    expect(tr).toMatchObject({kind: 'corner', sx: -1, sy: -1, ambiguous: false});
    if (tr.kind == 'corner') {
      expect(tr.cornerX).toBeCloseTo(50, 5);
      expect(tr.cornerY).toBeCloseTo(40, 5);
    }
  });

  test('angle mode computes skew, runout per 100 mm, and multi-point straightness', () => {
    const a = fitCenter([{x: 0, y: 0}, {x: 100, y: 0.5}], DEFAULT_TIP_DIA_MM, 'angle');
    expect(a.kind).toBe('angle');
    if (a.kind == 'angle') {
      expect(a.refAxis).toBe('x');
      expect(a.skewDeg).toBeCloseTo(Math.atan2(0.5, 100) * 180 / Math.PI, 4);
      expect(a.runoutPer100).toBeCloseTo(0.5, 4);
      expect(a.maxDeviation).toBeCloseTo(0, 6);
    }
  });

  test('distance mode computes ΔX, ΔY, distance, angle, and ID/OD spans', () => {
    const d = fitCenter([{x: 10, y: 20}, {x: 13, y: 24}], 4, 'distance');
    expect(d.kind).toBe('distance');
    if (d.kind == 'distance') {
      expect(d.dx).toBeCloseTo(3, 5);
      expect(d.dy).toBeCloseTo(4, 5);
      expect(d.dist).toBeCloseTo(5, 5);
      expect(d.idSpan).toBeCloseTo(9, 5);
      expect(d.odSpan).toBeCloseTo(1, 5);
    }
  });

  test('[R173] ID / OD with 2 points give a provisional circle centered on their midpoint', () => {
    const id = fitCenter([{x: 10, y: 3}, {x: 30, y: 3}], 4, 'id');
    expect(id).toMatchObject({kind: 'circle', provisional: true, cx: 20, cy: 3, centerRadius: 10, wallRadius: 12, featureDiameter: 24});
    const od = fitCenter([{x: 10, y: 3}, {x: 30, y: 3}], 4, 'od');
    expect(od).toMatchObject({kind: 'circle', provisional: true, cx: 20, cy: 3, wallRadius: 8, featureDiameter: 16});
    // a 3rd point replaces it with the exact circle
    const exact = fitCenter([{x: 10, y: 3}, {x: 30, y: 3}, {x: 20, y: 13}], 4, 'id');
    expect(exact.kind == 'circle' && exact.provisional).toBeFalsy();
  });

  test('Inside and Outside 2-point modes compute opposing wall positions and single-axis center', () => {
    // 20 mm wide slot centered at X=50 with 2.54 mm (0.1") tip -> touches at 41.27 and 58.73
    const inside = fitCenter([{x: 41.27, y: 5}, {x: 58.73, y: 5}], DEFAULT_TIP_DIA_MM, 'inside');
    expect(inside.kind).toBe('planes');
    if (inside.kind == 'planes') {
      expect(inside.pair.axis).toBe('x');
      expect(inside.pair.center).toBeCloseTo(50, 5);
      expect(inside.pair.wallLo).toBeCloseTo(40, 5);
      expect(inside.pair.wallHi).toBeCloseTo(60, 5);
      expect(inside.pair.featureWidth).toBeCloseTo(20, 5);
    }

    // 20 mm wide block centered at Y=30 with 2.54 mm tip -> touches at 18.73 and 41.27
    const outside = fitCenter([{x: 2, y: 18.73}, {x: 2, y: 41.27}], DEFAULT_TIP_DIA_MM, 'outside');
    expect(outside.kind).toBe('planes');
    if (outside.kind == 'planes') {
      expect(outside.pair.axis).toBe('y');
      expect(outside.pair.center).toBeCloseTo(30, 5);
      expect(outside.pair.wallLo).toBeCloseTo(20, 5);
      expect(outside.pair.wallHi).toBeCloseTo(40, 5);
      expect(outside.pair.featureWidth).toBeCloseTo(20, 5);
    }
  });

  test('Inside and Outside 4-point modes combine perpendicular pairs into a 2D pocket/block', () => {
    const rect = fitCenter([
      {x: 11.27, y: 0}, {x: 28.73, y: 0}, // X walls at 10 and 30 -> cx=20, w=20
      {x: 20, y: 6.27}, {x: 20, y: 13.73}, // Y walls at 5 and 15 -> cy=10, h=10
    ], DEFAULT_TIP_DIA_MM, 'inside');
    expect(rect.kind).toBe('rect');
    if (rect.kind == 'rect') {
      expect(rect.cx).toBeCloseTo(20, 5);
      expect(rect.cy).toBeCloseTo(10, 5);
      expect(rect.widthX).toBeCloseTo(20, 5);
      expect(rect.widthY).toBeCloseTo(10, 5);
      expect(rect.xMin).toBeCloseTo(10, 5);
      expect(rect.xMax).toBeCloseTo(30, 5);
      expect(rect.yMin).toBeCloseTo(5, 5);
      expect(rect.yMax).toBeCloseTo(15, 5);
    }
  });

  test('ID and OD 3-point modes compute exact wall radius from probe tip radius', () => {
    const cx = 500.25, cy = -312.75, centerR = 15;
    const pts = [0, 110, 235].map(deg => {
      const a = deg * Math.PI / 180;
      return {x: cx + centerR * Math.cos(a), y: cy + centerR * Math.sin(a)};
    });
    const id = fitCenter(pts, 4, 'id');
    expect(id.kind).toBe('circle');
    if (id.kind == 'circle') {
      expect(id.cx).toBeCloseTo(cx, 6);
      expect(id.cy).toBeCloseTo(cy, 6);
      expect(id.centerRadius).toBeCloseTo(15, 6);
      expect(id.wallRadius).toBeCloseTo(17, 6);
      expect(id.featureDiameter).toBeCloseTo(34, 6);
    }
    const od = fitCenter(pts, 4, 'od');
    expect(od.kind).toBe('circle');
    if (od.kind == 'circle') {
      expect(od.wallRadius).toBeCloseTo(13, 6);
      expect(od.featureDiameter).toBeCloseTo(26, 6);
    }
  });

  test('collinear points are rejected in ID/OD modes', () => {
    expect(fitCenter([{x: 0, y: 0}, {x: 10, y: 0}, {x: 20, y: 0}], 2.54, 'id')).toEqual({kind: 'collinear', mode: 'id', count: 3});
  });

  test('[E110] [R173] 4+ points geometric least-squares fit reports residuals and worst outlier', () => {
    const res = fitCenter([
      {x: 10, y: 0},
      {x: 0, y: 10},
      {x: -10, y: 0},
      {x: 0, y: -10.02},
    ], 4, 'id');
    expect(res.kind).toBe('circle');
    if (res.kind == 'circle') {
      expect(res.cx).toBeCloseTo(0, 5);
      expect(res.cy).toBeCloseTo(-0.01, 4);
      expect(res.centerRadius).toBeCloseTo(10.005, 4);
      expect(res.wallRadius).toBeCloseTo(12.005, 4);
      expect(res.featureDiameter).toBeCloseTo(24.01, 4);
      expect(res.maxError).toBeCloseTo(0.005, 4);
      expect(res.rmsError).toBeCloseTo(0.005, 4);
    }

    const withOutlier = fitCenter([0, 60, 120, 180, 240, 300].map((deg, idx) => {
      const a = deg * Math.PI / 180;
      const r = idx == 3 ? 20.5 : 20;
      return {x: r * Math.cos(a), y: r * Math.sin(a)};
    }), 2.54, 'id');
    expect(withOutlier.kind).toBe('circle');
    if (withOutlier.kind == 'circle') {
      expect(withOutlier.worstIndex).toBe(3);
      expect(withOutlier.maxError).toBeGreaterThan(0.15);
    }
  });
});

describe('[U81] [R173] CenterPanel UI', () => {
  let store: CenterStore;
  let save: jest.Mock;
  let panel: CenterPanel;

  beforeEach(() => {
    document.body.innerHTML = '';
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    clearWorkZeroProbed();
    currentModal.units = 'G21';
    store = {centerTipDia: 4, centerMode: 'id'};
    save = jest.fn();
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCanvasCtx() as any);
    panel = new CenterPanel(store, save);
    const holder = document.createElement('div');
    Object.defineProperty(holder, 'clientWidth', {value: 400});
    Object.defineProperty(holder, 'clientHeight', {value: 300});
    holder.appendChild(panel.canvas);
    document.body.append(holder, panel.setup);
    panel.setVisible(true);
  });

  afterEach(() => {
    while (getActiveModal() != null) closeModal();
    jest.restoreAllMocks();
    document.body.innerHTML = '';
  });

  const recordAt = (mx: number, my: number, state = 'Idle', wcoX = 0, wcoY = 0) => {
    processMachineState(`<${state}|MPos:${mx},${my},0|FS:0,0|WCO:${wcoX},${wcoY},0>`);
    panel.refreshLive();
    (document.getElementById('center-record') as HTMLButtonElement).click();
  };

  test('[E110] [R173] [R272] ID mode requires 3+ points, fits circle & ID diameter, and Set X0 Y0 sends G10 L20 P1', () => {
    recordAt(10, 0);
    recordAt(-10, 0);
    // 2 opposite points: provisional circle, Go Center enabled (to the midpoint), Set X0 Y0 still disabled
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById('center-go') as HTMLButtonElement).disabled).toBe(false);
    expect(document.getElementById('center-result')!.textContent).toContain('Provisional');
    expect(document.getElementById('center-result')!.textContent).toContain('~24.00 mm');
    (document.getElementById('center-go') as HTMLButtonElement).click();
    (Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'Yes') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G90 G0 X0 Y0']);
    (sendCommandAndGetStatus as jest.Mock).mockClear();

    recordAt(0, 10);
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(false);
    expect(document.getElementById('center-result')!.textContent).toContain('ID Ø');
    expect(document.getElementById('center-result')!.textContent).not.toContain('Provisional');

    recordAt(0, -10.02);
    const resultText = document.getElementById('center-result')!.textContent!;
    expect(resultText).toContain('24.01 mm');
    expect(resultText).toContain('Fit Error');

    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P1 X0 Y-10.01']);
  });

  test('[R173] Inside / Outside 2-point mode zeroes and moves only the measured axis', () => {
    (document.getElementById('center-mode-outside') as HTMLButtonElement).click();
    expect(store.centerMode).toBe('outside');
    recordAt(30, 20, 'Idle', 10, 5);
    recordAt(10, 20, 'Idle', 10, 5);
    // X center in machine coords = 20 (work X = 10), outside width = 20 - 4 = 16 mm
    expect(document.getElementById('center-zero')!.textContent).toContain('Set X0');
    expect(document.getElementById('center-go')!.textContent).toContain('Go X');
    expect(document.getElementById('center-result')!.textContent).toContain('16.00 mm');

    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P1 X-10']);

    // After Set X0, recorded points shifted into the new origin so center is now X = 0
    (document.getElementById('center-go') as HTMLButtonElement).click();
    const okBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'Yes') as HTMLButtonElement;
    okBtn.click();
    expect(sent()).toEqual(['G10 L20 P1 X-10', 'G90 G0 X0']);
  });

  test('[R173] recorded points stay independent when DRO work X/WCO changes', () => {
    (document.getElementById('center-mode-inside') as HTMLButtonElement).click();
    recordAt(10, 0, 'Idle', 0, 0);
    // Simulate user changing X in the DRO (WCO shifts while MPos stays 10)
    processMachineState('<Idle|MPos:10,0,0|FS:0,0|WCO:-20,0,0>');
    panel.refreshLive();
    // P1 must remain X 10.00 (not jump to X 30.00!)
    expect(document.getElementById('center-points')!.children[0].textContent).toContain('X 10.00');
    // And recording a second point at the new work X=30 succeeds as a distinct point
    (document.getElementById('center-record') as HTMLButtonElement).click();
    expect(document.getElementById('center-points')!.children.length).toBe(2);
    expect(document.getElementById('center-result')!.textContent).toContain('X 20.00 mm');
  });

  test('[R173] Edge X+ and Edge Y- modes zero at the tip-offset edge and move only that axis', () => {
    // Tip Ø = 4 mm (R = 2 mm)
    (document.getElementById('center-mode-edge-x+') as HTMLButtonElement).click();
    recordAt(10, 5);
    // Edge X = 10 + 2 = 12.00; Set X0 at curX=10 sends G10 L20 P1 X-2 (so edge becomes X=0)
    expect(document.getElementById('center-result')!.textContent).toContain('X 12.00 mm');
    expect(document.getElementById('center-zero')!.textContent).toContain('Set X0');
    expect(document.getElementById('center-go')!.textContent).toContain('Go X Edge');
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P1 X-2']);

    // Switch to Edge Y-, clear, touch Y=20 -> Edge Y = 20 - 2 = 18.00
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    (document.getElementById('center-mode-edge-y-') as HTMLButtonElement).click();
    recordAt(10, 20);
    expect(document.getElementById('center-result')!.textContent).toContain('Y 18.00 mm');
    expect(document.getElementById('center-zero')!.textContent).toContain('Set Y0');
    (document.getElementById('center-go') as HTMLButtonElement).click();
    const okBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'Yes') as HTMLButtonElement;
    okBtn.click();
    expect(sent()).toEqual(['G10 L20 P1 X-2', 'G90 G0 Y18']);
  });

  test('[R173] Corner BL mode zeroes X0 Y0 at the corner and Go Corner moves XY', () => {
    // Tip Ø = 4 mm (R = 2 mm); part BL corner at (10, 20)
    (document.getElementById('center-cat-corner') as HTMLButtonElement).click();
    expect(store.centerMode).toBe('corner-bl');
    recordAt(8, 28);   // left wall -> cornerX = 8 + 2 = 10
    recordAt(18, 18);  // front wall -> cornerY = 18 + 2 = 20
    expect(document.getElementById('center-result')!.textContent).toContain('X 10.00');
    expect(document.getElementById('center-result')!.textContent).toContain('Y 20.00');

    // Currently at (18, 18): Set X0 Y0 sends G10 L20 P1 X8 Y-2 so (10, 20) becomes (0, 0)
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P1 X8 Y-2']);

    (document.getElementById('center-go') as HTMLButtonElement).click();
    const okBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'Yes') as HTMLButtonElement;
    okBtn.click();
    expect(sent()).toEqual(['G10 L20 P1 X8 Y-2', 'G90 G0 X0 Y0']);
  });

  test('[R173] Angle, Distance (live caliper), and Z Surface touch-off modes work end-to-end', () => {
    // Angle mode
    (document.getElementById('center-cat-inspect') as HTMLButtonElement).click();
    expect(store.centerMode).toBe('angle');
    recordAt(0, 0);
    recordAt(100, 1);
    expect(document.getElementById('center-result')!.textContent).toContain('1.000 mm / 100 mm');
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(true);

    // Distance mode with live preview from P1
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    (document.getElementById('center-mode-distance') as HTMLButtonElement).click();
    recordAt(0, 0);
    processMachineState('<Idle|MPos:3,4,0|FS:0,0|WCO:0,0,0>');
    panel.refreshLive();
    expect(document.getElementById('center-result')!.textContent).toContain('5.00 mm');

    // Z Surface touch-off mode with 25.4 mm (1") gauge block preset
    (document.getElementById('center-mode-z-surface') as HTMLButtonElement).click();
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(false);
    expect((document.getElementById('center-go') as HTMLButtonElement).disabled).toBe(true);
    const blockBtn = Array.from(document.getElementById('center-z-presets')!.querySelectorAll('button'))
      .find(b => b.textContent!.includes('25.4')) as HTMLButtonElement;
    blockBtn.click();
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P1 Z25.4']);
  });

  test('[E232] [R272] [R173] with another work offset active, Set selects G54 before writing it', () => {
    currentModal.wcs = 'G55';  // e.g. left active by a program from another CAM system
    try {
      (document.getElementById('center-cat-inspect') as HTMLButtonElement).click();
      (document.getElementById('center-mode-z-surface') as HTMLButtonElement).click();
      const blockBtn = Array.from(document.getElementById('center-z-presets')!.querySelectorAll('button'))
        .find(b => b.textContent!.includes('25.4')) as HTMLButtonElement;
      blockBtn.click();
      (document.getElementById('center-zero') as HTMLButtonElement).click();
      expect(sent()).toEqual(['G54', 'G10 L20 P1 Z25.4']);

      // corner: one G10 for both axes, after G54
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      (document.getElementById('center-cat-corner') as HTMLButtonElement).click();
      recordAt(8, 28);
      recordAt(18, 18);
      (document.getElementById('center-zero') as HTMLButtonElement).click();
      expect(sent()).toEqual(['G54', 'G10 L20 P1 X8 Y-2']);
    } finally {
      currentModal.wcs = 'G54';
    }
  });

  test('[R173] rejects duplicate touch at same coordinates and allows deleting a bad point', () => {
    (document.getElementById('center-mode-inside') as HTMLButtonElement).click();
    recordAt(10, 0);
    recordAt(10.001, 0.001);
    expect(document.getElementById('center-points')!.children.length).toBe(1);
    expect(document.getElementById('center-result')!.textContent).toContain('Same point');

    recordAt(30, 0);
    expect(document.getElementById('center-points')!.children.length).toBe(2);
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(false);

    (document.getElementById('center-del-1') as HTMLButtonElement).click();
    expect(document.getElementById('center-points')!.children.length).toBe(1);
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(true);
  });

  test('[R173] actions stay disabled when machine is not Idle', () => {
    (document.getElementById('center-mode-inside') as HTMLButtonElement).click();
    recordAt(10, 0, 'Run');
    recordAt(-10, 0, 'Run');
    expect((document.getElementById('center-zero') as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById('center-go') as HTMLButtonElement).disabled).toBe(true);
  });

  test('[R173] Inside/Outside 4-point rect, Y-axis planes, same-axis warning, tip-too-large, and 5th-point cap', () => {
    // Inside 2-point Y planes -> Set Y0 and Go Y
    (document.getElementById('center-mode-inside') as HTMLButtonElement).click();
    recordAt(0, 10);
    recordAt(0, 30);
    expect(document.getElementById('center-zero')!.textContent).toContain('Set Y0');
    expect(document.getElementById('center-go')!.textContent).toContain('Go Y');
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P1 Y10']);
    (document.getElementById('center-go') as HTMLButtonElement).click();
    (Array.from(document.querySelectorAll('button')).find(b => b.textContent == 'Yes') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P1 Y10', 'G90 G0 Y0']);
    (sendCommandAndGetStatus as jest.Mock).mockClear();

    // Same-axis 4 points (all along Y) triggers same-axis warning
    recordAt(0, 12);
    recordAt(0, 28);
    expect(document.getElementById('center-result')!.textContent).toContain('also on Y');

    // 5th point hits 4-wall cap
    recordAt(5, 5);
    expect(document.getElementById('center-result')!.textContent).toContain('4 walls already recorded');

    // Clear and record 4 perpendicular points -> rect (Pocket), Set X0 Y0 and Go Center
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(10, 0);
    recordAt(30, 0);
    recordAt(20, 5);
    recordAt(20, 15);
    expect(document.getElementById('center-result')!.textContent).toContain('Pocket');
    expect(document.getElementById('center-zero')!.textContent).toContain('Set X0 Y0');
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()).toEqual(['G10 L20 P1 X0 Y5']);

    // Outside mode with span smaller than Tip Ø (4 mm) -> tipTooLarge warning on both planes & rect
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    (document.getElementById('center-mode-outside') as HTMLButtonElement).click();
    recordAt(0, 0);
    recordAt(2, 0);
    expect(document.getElementById('center-result')!.textContent).toContain('smaller than Tip');
    recordAt(1, 0);
    recordAt(1, 2);
    expect(document.getElementById('center-result')!.textContent).toContain('Block');
    expect(document.getElementById('center-result')!.textContent).toContain('smaller than Tip');
  });

  test('[R173] Edge spread severity levels, all 4 edge/corner modes, and 2-point cap', () => {
    // Edge Y+ with 2 touches: spread 0.03 (warning) then 0.08 (error), plus Set Y0
    (document.getElementById('center-cat-edge') as HTMLButtonElement).click();
    (document.getElementById('center-mode-edge-x-') as HTMLButtonElement).click();
    panel.draw();
    (document.getElementById('center-mode-edge-y+') as HTMLButtonElement).click();
    panel.draw();
    recordAt(0, 20);
    recordAt(10, 20.01);
    expect(document.getElementById('center-result')!.querySelector('.measureOkText')).not.toBeNull();
    recordAt(20, 20.03);
    expect(document.getElementById('center-result')!.querySelector('.centerWarnText')).not.toBeNull();
    recordAt(30, 20.08);
    expect(document.getElementById('center-result')!.querySelector('.centerErrText')).not.toBeNull();
    expect(document.getElementById('center-points')!.textContent).toContain('+');
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    expect(sent()[0]).toMatch(/^G10 L20 P1 Y/);

    // Corner BR, TL, TR schematics + ambiguous corner warning + 3rd-point cap
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    for (const m of ['corner-br', 'corner-tl', 'corner-tr']) {
      (document.getElementById(`center-mode-${m}`) as HTMLButtonElement).click();
    }
    recordAt(10, 10);
    recordAt(10, 12); // both points on same vertical line -> ambiguous
    expect(document.getElementById('center-result')!.textContent).toContain('same side');
    recordAt(20, 20); // 3rd point capped
    expect(document.getElementById('center-result')!.textContent).toContain('2 points already recorded');
  });

  test('[R173] ID/OD collinear, narrow arc, tip-too-large, fit error tiers, OD schematic, Angle 3-pt/Y-ref/inch, Distance 2-pt', () => {
    // Collinear 3 points
    (document.getElementById('center-mode-od') as HTMLButtonElement).click();
    recordAt(0, 0);
    recordAt(10, 0);
    recordAt(20, 0);
    expect(document.getElementById('center-result')!.textContent).toContain('nearly collinear');

    // Narrow arc + tip too large (tiny circle R=1 < tipR=2)
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(1, 0);
    recordAt(0.95, 0.31);
    recordAt(0.8, 0.6);
    expect(document.getElementById('center-result')!.textContent).toContain('smaller than Tip radius');

    // Narrow arc on larger circle (R=20, < 90 deg span)
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(20, 0);
    recordAt(20 * Math.cos(0.2), 20 * Math.sin(0.2));
    recordAt(20 * Math.cos(0.4), 20 * Math.sin(0.4));
    expect(document.getElementById('center-result')!.textContent).toContain('Narrow arc');

    // 4-point fit error tiers: warning (> 0.02) and error (> 0.05) + worst row highlight
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(10, 0);
    recordAt(0, 10);
    recordAt(-10, 0);
    recordAt(0, -10.12); // maxError ~0.03 (warning)
    expect(document.getElementById('center-result')!.querySelector('.centerWarnText')).not.toBeNull();
    expect(document.getElementById('center-points')!.querySelector('.centerPointWorst')).not.toBeNull();

    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(10, 0);
    recordAt(0, 10);
    recordAt(-10, 0);
    recordAt(0, -10.4); // maxError ~0.10 (error)
    expect(document.getElementById('center-result')!.querySelector('.centerErrText')).not.toBeNull();

    // Angle 3-pt vertical (Y ref) in inch mode shows Straightness and in / in runout
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    currentModal.units = 'G20';
    (document.getElementById('center-mode-angle') as HTMLButtonElement).click();
    recordAt(0, 0);
    recordAt(0.1, 50);
    recordAt(0, 100);
    const angleText = document.getElementById('center-result')!.textContent!;
    expect(angleText).toContain('from Y');
    expect(angleText).toContain('in / in');
    expect(angleText).toContain('Straightness');

    // Distance 2-pt locked result with ID/OD span
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    (document.getElementById('center-mode-distance') as HTMLButtonElement).click();
    recordAt(0, 0);
    recordAt(30, 40);
    const distText = document.getElementById('center-result')!.textContent!;
    expect(distText).toContain('Distance');
    expect(distText).toContain('ID / OD Span');

    // Z-surface in inch mode shows inch presets and updates via refresh()
    (document.getElementById('center-mode-z-surface') as HTMLButtonElement).click();
    panel.refresh();
    expect(document.getElementById('center-z-presets')!.textContent).toContain('1.000"');
  });

  test('[R186] Setup category toggles SetupOriginPanel, hides XY controls, and hidden refreshLive is a no-op', () => {
    const drawSpy = jest.spyOn(panel.setupOrigin, 'draw');
    (document.getElementById('center-cat-setup') as HTMLButtonElement).click();
    expect(store.centerSetupOrigin).toBe(true);
    expect(save).toHaveBeenCalled();
    expect(document.getElementById('center-result')!.style.display).toBe('none');
    expect(document.getElementById('center-actions')!.style.display).toBe('none');
    expect(drawSpy).toHaveBeenCalled();

    // Switching back to Center restores XY controls
    (document.getElementById('center-cat-center') as HTMLButtonElement).click();
    expect(store.centerSetupOrigin).toBe(false);
    expect(document.getElementById('center-result')!.style.display).toBe('');
    expect(document.getElementById('center-actions')!.style.display).toBe('');

    // refreshLive does nothing while panel is hidden
    panel.setVisible(false);
    const prevHtml = document.getElementById('center-result')!.innerHTML;
    processMachineState('<Idle|MPos:99,99,0|FS:0,0|WCO:0,0,0>');
    panel.refreshLive();
    expect(document.getElementById('center-result')!.innerHTML).toBe(prevHtml);
  });

  test('[E251] [R173] [R283] Measure auto-syncs Probe / Tip Ø from configured PROBE tool, preserves manual override, and re-syncs on probe diameter change', async () => {
    processTools('[TOOLS:1,6mm flat,0;15,--,0]');
    try {
      // Configure T15 as PROBE with 2 mm ruby tip -> auto-syncs Measure tip Ø to 2.00 mm
      await setToolParams(15, {type: 'PROBE', diameterMm: 2});
      panel.refresh();
      expect(store.centerTipDia).toBe(2);
      expect(document.getElementById('center-tip')!.textContent).toBe('2.00 mm');

      // Manual override in Measure tab to 4 mm is preserved across refresh while probe stays 2 mm
      document.getElementById('center-tip')!.click();
      expect(getActiveModal()).not.toBeNull();
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent == '4')!.click();
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent == 'Set')!.click();
      expect(store.centerTipDia).toBe(4);
      expect(store.centerTipDiaManual).toBe(true);
      panel.refresh();
      expect(store.centerTipDia).toBe(4);
      expect(document.getElementById('center-tip')!.textContent).toBe('4.00 mm');

      // Editing T15 probe Tip Ø to 3 mm re-syncs Measure to 3.00 mm
      await setToolParams(15, {diameterMm: 3});
      panel.refresh();
      expect(store.centerTipDia).toBe(3);
      expect(store.centerTipDiaManual).toBe(false);
      expect(document.getElementById('center-tip')!.textContent).toBe('3.00 mm');
    } finally {
      closeModal();
      clearTool(15);
    }
  });

  test('[R299] [R173] Set feature zero records exact probed axes on G10 success and does not record on failure', async () => {
    const flush = () => Promise.resolve().then(() => Promise.resolve());

    // Z surface -> ['Z']
    (document.getElementById('center-cat-inspect') as HTMLButtonElement).click();
    (document.getElementById('center-mode-z-surface') as HTMLButtonElement).click();
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    panel.refreshLive();
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y']);

    // Edge X+ -> ['X']
    clearWorkZeroProbed();
    (document.getElementById('center-cat-edge') as HTMLButtonElement).click();
    (document.getElementById('center-mode-edge-x+') as HTMLButtonElement).click();
    recordAt(10, 5);
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['Y', 'Z']);

    // Edge Y- -> ['Y']
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    (document.getElementById('center-mode-edge-y-') as HTMLButtonElement).click();
    recordAt(10, 20);
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['Z']);

    // Planes X then Y -> ['X'] then ['Y']
    clearWorkZeroProbed();
    (document.getElementById('center-cat-center') as HTMLButtonElement).click();
    (document.getElementById('center-mode-inside') as HTMLButtonElement).click();
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(10, 0);
    recordAt(30, 0);
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['Y', 'Z']);

    clearWorkZeroProbed();
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(0, 10);
    recordAt(0, 30);
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Z']);

    // 4-point rect -> ['X', 'Y']
    clearWorkZeroProbed();
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(10, 0);
    recordAt(30, 0);
    recordAt(20, 5);
    recordAt(20, 15);
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['Z']);

    // Circle (ID) -> ['X', 'Y']
    clearWorkZeroProbed();
    (document.getElementById('center-mode-id') as HTMLButtonElement).click();
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(10, 0);
    recordAt(0, 10);
    recordAt(-10, 0);
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['Z']);

    // Corner -> ['X', 'Y'], combined with Z -> fully probed
    clearWorkZeroProbed();
    (document.getElementById('center-cat-corner') as HTMLButtonElement).click();
    (document.getElementById('center-clear') as HTMLButtonElement).click();
    recordAt(8, 28);
    recordAt(18, 18);
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['Z']);

    (document.getElementById('center-cat-inspect') as HTMLButtonElement).click();
    (document.getElementById('center-mode-z-surface') as HTMLButtonElement).click();
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(isWorkZeroProbed()).toBe(true);

    // Rejected G10 command must NOT record evidence
    clearWorkZeroProbed();
    (sendCommandAndGetStatus as jest.Mock).mockRejectedValueOnce(new Error('error:9'));
    (document.getElementById('center-zero') as HTMLButtonElement).click();
    await flush();
    expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);
  });

  test('[E283] [E284] [R300] [R173] [R299] [M75] Measure Z zero requires T<ref> (sending G43.1 Z0 before G10 L20), blocks non-ref tools without marking Z probed, and allows XY', async () => {
    const flush = () => Promise.resolve().then(() => Promise.resolve());
    const errSpy = jest.spyOn(messages, 'error').mockImplementation(() => {});
    try {
      replaceTools([]);
      for (let n = 1; n <= 15; n++) {
        tools[n].name = '--';
        tools[n].offset = 0;
      }
      processTools('[TOOLS:1,ref,0;4,6mm flat,0;5,3mm ball,0;15,--,0]');
      currentModal.tool = 1;
      await setCurrentToolOffset(-50);
      currentModal.tool = 4;
      await setCurrentToolOffset(-70);  // -20 mm

      (document.getElementById('center-cat-inspect') as HTMLButtonElement).click();
      (document.getElementById('center-mode-z-surface') as HTMLButtonElement).click();
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
      panel.refreshLive();

      // Measured non-ref T4: blocked with [M75], sends nothing, Z NOT probed
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      clearWorkZeroProbed();
      (document.getElementById('center-zero') as HTMLButtonElement).click();
      await flush();
      const t4Msg = 'Cannot zero Z with T4 selected. Load reference tool T1 to zero Z.';
      expect(sent()).toEqual([]);
      expect(errSpy).toHaveBeenCalledWith(t4Msg);
      expect(document.body.textContent).toContain(t4Msg);
      expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);
      while (getActiveModal() != null) closeModal();

      // Unmeasured non-ref T5: also blocked with [M75], sends nothing, Z NOT probed
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      currentModal.tool = 5;
      (document.getElementById('center-zero') as HTMLButtonElement).click();
      await flush();
      const t5Msg = 'Cannot zero Z with T5 selected. Load reference tool T1 to zero Z.';
      expect(sent()).toEqual([]);
      expect(errSpy).toHaveBeenCalledWith(t5Msg);
      expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);
      while (getActiveModal() != null) closeModal();

      // Reference T1: Measure Z Surface Set Z0 sends G43.1 Z0 then G10 L20 P1 Z0 and marks Z probed
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      currentModal.tool = 1;
      (document.getElementById('center-zero') as HTMLButtonElement).click();
      await flush();
      expect(sent()).toEqual(['G43.1 Z0', 'G10 L20 P1 Z0']);
      expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y']);

      // X-only Measure zero with non-ref T5 still succeeds without G43.1
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      clearWorkZeroProbed();
      currentModal.tool = 5;
      (document.getElementById('center-cat-edge') as HTMLButtonElement).click();
      (document.getElementById('center-mode-edge-x+') as HTMLButtonElement).click();
      recordAt(10, 5);
      (document.getElementById('center-zero') as HTMLButtonElement).click();
      await flush();
      expect(sent()).toEqual(['G10 L20 P1 X-2']);
      expect(missingProbedWorkZeroAxes()).toEqual(['Y', 'Z']);

      // Configure T15 as PROBE: non-ref T5 blocked referencing T15, while T15 itself succeeds with G43.1 Z0
      await setToolParams(15, {type: 'PROBE', diameterMm: 2});
      (sendCommandAndGetStatus as jest.Mock).mockClear();
      clearWorkZeroProbed();
      (document.getElementById('center-cat-inspect') as HTMLButtonElement).click();
      (document.getElementById('center-mode-z-surface') as HTMLButtonElement).click();
      (document.getElementById('center-zero') as HTMLButtonElement).click();
      await flush();
      const probeMsg = 'Cannot zero Z with T5 selected. Load reference tool T15 to zero Z.';
      expect(sent()).toEqual([]);
      expect(errSpy).toHaveBeenCalledWith(probeMsg);
      expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y', 'Z']);
      while (getActiveModal() != null) closeModal();

      currentModal.tool = 15;
      (document.getElementById('center-zero') as HTMLButtonElement).click();
      await flush();
      expect(sent()).toEqual(['G43.1 Z0', 'G10 L20 P1 Z0']);
      expect(missingProbedWorkZeroAxes()).toEqual(['X', 'Y']);
    } finally {
      errSpy.mockRestore();
      clearTool(15);
      replaceTools([]);
      currentModal.tool = 0;
      localStorage.clear();
    }
  });
});
