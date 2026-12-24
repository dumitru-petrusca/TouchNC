jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
  sendCommand: jest.fn(() => Promise.resolve()),
  sendHttpRequest: jest.fn(() => Promise.resolve('{"tools":{}}')),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('./numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
}));
jest.mock('../machine/holderFromPhoto', () => ({
  preparePhotoForGemini: jest.fn(),
  extractHolderFromPhoto: jest.fn(),
}));
jest.mock('three/examples/jsm/controls/OrbitControls.js', () => ({
  OrbitControls: jest.fn(),
}));
jest.mock('../fs/dropboxdialog', () => ({
  dropbox: {connected: jest.fn(() => false), download: jest.fn(), overwriteFile: jest.fn()},
}));

import './ui';
import './button';
import {Numpad} from './numpad';
import {preferences} from '../config/preferences';
import {processMachineState} from '../machine/machine';
import {processModal} from '../machine/modal';
import * as toolsMod from '../machine/tools';
import {deleteToolHolder, getToolHolder, getToolHolders, loadToolParams, saveToolHolder} from '../machine/tools';
import {CAT40_FLANGE_SEGMENTS, DEFAULT_HOLDERS, FLANGE_SPECS, hasCat40Flange, HolderSegment, splitFlange} from '../machine/toolHolders';
import {extractHolderFromPhoto, preparePhotoForGemini} from '../machine/holderFromPhoto';
import * as viewer3dMod from './toolHolderViewer3d';
import {closeModal, getActiveModal, pushModal} from '../dialog/modaldlg';
import {initPhoneCapture, openToolHolderDialog, renderHolderProfileSvg} from './toolHolderDialog';
import {dropbox} from '../fs/dropboxdialog';
import {DropboxError} from '../fs/dropbox';
import {writeFile} from '../http/http';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));
// jsdom lacks TextEncoder/TextDecoder, used by the holder Dropbox export ([R294])
Object.assign(globalThis, {TextEncoder: require('util').TextEncoder, TextDecoder: require('util').TextDecoder});

const numpadCalls = () => (Numpad as unknown as jest.Mock).mock.calls;
const flush = () => new Promise(r => setTimeout(r, 0));

const dlg = () => document.getElementById('tool-holders-dialog')!;
const segPills = () => [...dlg().querySelectorAll<HTMLButtonElement>('#tool-holder-seg-pills button[data-seg-pill]')];
const errorBanner = () => dlg().querySelector('#tool-holder-error') as HTMLElement;
const fieldValue = (id: string) => dlg().querySelector(`${id} .numFieldInlineValue`)!.textContent;
const commitField = (id: string, value: string) => {
  (dlg().querySelector(id) as HTMLButtonElement).click();
  (numpadCalls().at(-1)![2] as (v: string) => void)(value);
};

describe('[U89] [R258] [R259] [R269] toolHolderDialog', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    document.body.innerHTML = '';
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    await loadToolParams();  // [R286] reseed the default holder library
    jest.clearAllMocks();
  });

  afterEach(async () => {
    while (getActiveModal() != null) closeModal('');
    jest.useRealTimers();
    jest.restoreAllMocks();
    await loadToolParams();  // [R286] reseed the default holder library
    document.body.innerHTML = '';
  });

  describe('renderHolderProfileSvg', () => {
    const sampleSegs: HolderSegment[] = [
      {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
      {heightMm: 10, bottomDiameterMm: 24, topDiameterMm: 30, finish: 'dark'},
      {heightMm: 22, bottomDiameterMm: 34, topDiameterMm: 34, finish: 'knurled'},
      {heightMm: 15, bottomDiameterMm: 44, topDiameterMm: 44, finish: 'steel'},
    ];

    test('renders placeholder SVG when segment list is empty', () => {
      const svg = renderHolderProfileSvg([]);
      expect(svg).toContain('Enter valid segment dimensions');
      expect(svg).not.toContain('data-segment');
    });

    test('renders flat, ball, bull, v, and tapered tools plus nut slots, knurl pattern, and selected overlay', () => {
      const flatSvg = renderHolderProfileSvg(sampleSegs, {type: 'FLAT', diameterMm: 6, fluteLengthMm: 18, stickoutMm: 30}, 2);
      expect(flatSvg).toContain('data-segment="2" data-finish="knurled" data-selected="true"');
      expect(flatSvg).toContain('url(#th-pattern-knurl)');
      expect(flatSvg).toContain('rx="1"'); // nut wrench slots

      const ballSvg = renderHolderProfileSvg(sampleSegs, {type: 'BALL', diameterMm: 8, fluteLengthMm: 20, stickoutMm: 25});
      expect(ballSvg).toContain('<path d="M ');

      const bullSvg = renderHolderProfileSvg(sampleSegs, {type: 'BULL', diameterMm: 10, cornerRadiusMm: 2, fluteLengthMm: 20, stickoutMm: 30});
      expect(bullSvg).toContain('A ');

      const vSvg = renderHolderProfileSvg(sampleSegs, {type: 'V', diameterMm: 6, tipAngleDeg: 60, fluteLengthMm: 10, stickoutMm: 20});
      expect(vSvg).toContain('polygon points="');

      const taperSvg = renderHolderProfileSvg(sampleSegs, {type: 'TAPERED', diameterMm: 4, taperAngleDeg: 5, fluteLengthMm: 16, stickoutMm: 24});
      expect(taperSvg).toContain('fill="url(#th-grad-flute)"');

      // Short nut segment (< 8 px height) skips wrench slot rects; inch mode formats with quotes
      processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
      const shortNutSvg = renderHolderProfileSvg([
        {heightMm: 2, bottomDiameterMm: 20, topDiameterMm: 20, finish: 'nut'},
        {heightMm: 120, bottomDiameterMm: 60, topDiameterMm: 60, finish: 'steel'},
      ]);
      expect(shortNutSvg).not.toContain('rx="1"');
      expect(shortNutSvg).toContain('&quot;');
    });
  });

  test('[E258] [U89] [R286] one flat list where every holder, including defaults, is editable and deletable', async () => {
    await saveToolHolder({id: 'mine', name: 'Mine', segments: [{heightMm: 20, bottomDiameterMm: 30, topDiameterMm: 30}]});
    openToolHolderDialog('er16');
    const rows = () => [...dlg().querySelectorAll<HTMLButtonElement>('#tool-holders-list button[data-holder-id]')];
    expect(rows().map(r => r.dataset.holderId)).toEqual(getToolHolders().map(h => h.id));
    expect([...rows().map(r => r.dataset.holderId)].sort()).toEqual([...DEFAULT_HOLDERS.map(h => h.id), 'mine'].sort());
    expect(dlg().querySelector('#tool-holders-list')!.textContent).not.toMatch(/Predefined|Custom|Standard/);
    for (const row of rows()) {
      row.click();
      expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).toBe(row.textContent);
      for (const id of ['#tool-holder-name', '#tool-holder-duplicate', '#tool-holder-delete', '#tool-holder-flange',
        '#tool-holder-seg-at', '#tool-holder-add-segment']) {
        expect((dlg().querySelector(id) as HTMLButtonElement).disabled).toBe(false);
      }
    }

    // Editing the former default ER16 saves it in place under the same ID ([R290]: segment 1 is under the flange)
    (dlg().querySelector('button[data-holder-id="er16"]') as HTMLButtonElement).click();
    expect(fieldValue('#tool-holder-seg-at')).toBe('23');
    commitField('#tool-holder-seg-at', '20');
    await flush();
    expect(getToolHolder('er16')!.segments.slice(0, 4).map(s => s.heightMm)).toEqual([18, 5, 8, 20]);
    expect(hasCat40Flange(getToolHolder('er16')!.segments)).toBe(true);

    // Deleting it removes it from the library and the list
    (dlg().querySelector('#tool-holder-delete') as HTMLButtonElement).click();
    await flush();
    expect(getToolHolder('er16')).toBeUndefined();
    expect(rows().some(r => r.dataset.holderId == 'er16')).toBe(false);
  });

  test('[R290] [U89] [R286] defaults to ER16 on unknown initial id, supports SVG segment picking, and duplicates', async () => {
    openToolHolderDialog('nonexistent-id');
    expect(dlg()).not.toBeNull();
    expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('ER16');

    // Clicking an SVG polygon selects that segment in fallback 2D mode
    const polys = dlg().querySelectorAll('#tool-holder-preview svg polygon[data-segment]');
    expect(polys.length).toBeGreaterThan(2);
    // [R290] stored segment 1 (second from the nose) is pill 3 of 4 counted from the flange
    polys[1].dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(segPills()[2].classList.contains('btnOn')).toBe(true);
    expect(dlg().querySelector('#tool-holder-preview svg polygon[data-selected="true"]')!.getAttribute('data-segment')).toBe('1');
    // Clicking a CAT40 flange segment (beyond bodyCount) is ignored
    polys[polys.length - 1].dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(segPills()[2].classList.contains('btnOn')).toBe(true);

    // Duplicate creates editable custom copy and auto-saves
    (dlg().querySelector('#tool-holder-duplicate') as HTMLButtonElement).click();
    await flush();
    const nameInput = dlg().querySelector('#tool-holder-name') as HTMLInputElement;
    expect(nameInput.value).toContain('copy');
    expect(getToolHolders().some(h => h.name == nameInput.value)).toBe(true);

    // Close button closes dialog
    (dlg().querySelector('#tool-holders-close') as HTMLButtonElement).click();
    expect(document.getElementById('tool-holders-dialog')).toBeNull();
  });

  test('[E266] [E267] [R290] [R291] [M69] [E259] [R287] new holder: flange-down segment add/remove/select/edit, finish, flange selector, rename auto-save, duplicate, delete', async () => {
    openToolHolderDialog();
    (dlg().querySelector('#tool-holder-new') as HTMLButtonElement).click();
    await flush();

    // Second "+ New" increments suffix to avoid name collision
    (dlg().querySelector('#tool-holder-new') as HTMLButtonElement).click();
    await flush();
    expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('Custom holder 2');

    // [R290] rows run flange-down: 25 mm Ø38→44.45 under the flange, then the Ø25 nose down to 45 mm
    expect(segPills()).toHaveLength(2);
    expect(segPills().map(p => p.title)).toEqual(['Segment 1 (below the flange)', 'Segment 2 (nose)']);
    expect(fieldValue('#tool-holder-seg-at')).toBe('25');

    // [E267] [R291] + Add appends a 10 mm segment below the nose (continuing its Ø25) and selects it
    (dlg().querySelector('#tool-holder-add-segment') as HTMLButtonElement).click();
    await flush();
    expect(segPills()).toHaveLength(3);
    expect(segPills()[2].classList.contains('btnOn')).toBe(true);
    expect([fieldValue('#tool-holder-seg-at'), fieldValue('#tool-holder-seg-bottom'), fieldValue('#tool-holder-seg-top')])
        .toEqual(['55', '25', '25']);

    // [E266] [R290] [M69] Bottom must be more than 0; NaN is ignored, rejects keep the value
    const atBtn = dlg().querySelector('#tool-holder-seg-at') as HTMLButtonElement;
    commitField('#tool-holder-seg-at', '0');
    expect(errorBanner().textContent).toBe('Segment 3: Bottom must be more than 0 mm.');
    commitField('#tool-holder-seg-at', 'abc');
    expect(fieldValue('#tool-holder-seg-at')).toBe('55');
    commitField('#tool-holder-seg-at', '67.5');
    await flush();
    expect(errorBanner().textContent).toBe('');
    expect(dlg().querySelector('#tool-holder-seg-at')).toBe(atBtn);  // updated in place
    expect(fieldValue('#tool-holder-seg-at')).toBe('67.5');

    segPills()[1].click();
    commitField('#tool-holder-seg-at', '30');
    await flush();
    // Only segment 2 and the one below changed length; every other bottom distance stayed put
    const saved = () => splitFlange(getToolHolders().find(h => h.name == 'Custom holder 2')!.segments).body;
    expect(saved().map(s => s.heightMm)).toEqual([37.5, 5, 25]);

    // Change finish select
    const finishSel = dlg().querySelector('#tool-holder-seg-finish') as HTMLSelectElement;
    finishSel.value = 'knurled';
    finishSel.dispatchEvent(new Event('change'));
    await flush();
    expect(dlg().querySelector('#tool-holder-preview svg')!.innerHTML).toContain('data-finish="knurled"');

    // Toggle CAT40 off and back on
    const flangeSel = () => dlg().querySelector('#tool-holder-flange') as HTMLSelectElement;
    const setFlange = (v: string) => {
      flangeSel().value = v;
      flangeSel().dispatchEvent(new Event('change'));
    };
    expect(flangeSel().value).toBe('CAT40');
    expect([...flangeSel().options].map(o => o.textContent)).toEqual(['None', 'CAT40', 'BT40', 'CAT30', 'BT30']);
    setFlange('');
    await flush();
    expect(flangeSel().value).toBe('');
    const savedNoCat = getToolHolders().find(h => h.name == 'Custom holder 2')!;
    expect(hasCat40Flange(savedNoCat.segments)).toBe(false);
    expect(savedNoCat.segments).toHaveLength(3);

    // [E259] [R287] BT40 replaces the CAT40 flange segments with the BT40 standard ones
    setFlange('BT40');
    await flush();
    const savedBt = getToolHolders().find(h => h.name == 'Custom holder 2')!;
    expect(splitFlange(savedBt.segments)).toMatchObject({flange: 'BT40'});
    expect(savedBt.segments.slice(-FLANGE_SPECS.BT40.segments.length)).toEqual(FLANGE_SPECS.BT40.segments);

    setFlange('CAT40');
    await flush();
    expect(flangeSel().value).toBe('CAT40');
    const savedWithCat = getToolHolders().find(h => h.name == 'Custom holder 2')!;
    expect(savedWithCat.segments).toHaveLength(3 + CAT40_FLANGE_SEGMENTS.length);

    // [E267] [R291] Remove: the segment below grows up to the one above, total height unchanged
    expect(segPills()[1].classList.contains('btnOn')).toBe(true);
    (dlg().querySelector('#tool-holder-remove-segment') as HTMLButtonElement).click();
    await flush();
    expect(saved().map(s => s.heightMm)).toEqual([42.5, 25]);
    expect(segPills()[1].classList.contains('btnOn')).toBe(true);
    expect(fieldValue('#tool-holder-seg-at')).toBe('67.5');
    // Removing the nose segment shortens the body; down to 1 segment -> Remove button disables
    (dlg().querySelector('#tool-holder-remove-segment') as HTMLButtonElement).click();
    await flush();
    expect(saved().map(s => s.heightMm)).toEqual([25]);
    expect(segPills()).toHaveLength(1);
    expect((dlg().querySelector('#tool-holder-remove-segment') as HTMLButtonElement).disabled).toBe(true);

    // Rename with empty name shows error banner; valid name debounces & flushes on blur/change
    jest.useFakeTimers();
    const nameInput = dlg().querySelector('#tool-holder-name') as HTMLInputElement;
    nameInput.value = '   ';
    nameInput.dispatchEvent(new Event('input'));
    jest.advanceTimersByTime(300);
    expect(errorBanner().textContent).toBe('Enter a holder name.');
    expect(errorBanner().style.display).toBe('block');

    nameInput.value = 'My Shrink Fit';
    nameInput.dispatchEvent(new Event('input'));
    nameInput.dispatchEvent(new Event('blur'));
    jest.useRealTimers();
    await flush();
    expect(errorBanner().textContent).toBe('');
    expect(getToolHolders().some(h => h.name == 'My Shrink Fit')).toBe(true);

    // Duplicate custom holder itself
    (dlg().querySelector('#tool-holder-duplicate') as HTMLButtonElement).click();
    await flush();
    expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('My Shrink Fit copy');

    // Delete removes it and falls back to another custom holder
    (dlg().querySelector('#tool-holder-delete') as HTMLButtonElement).click();
    await flush();
    expect(getToolHolders().some(h => h.name == 'My Shrink Fit copy')).toBe(false);
    expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).not.toBe('My Shrink Fit copy');
  });

  test('[E270] [R290] a Bottom moved past its neighbours absorbs the overrun segments; the next one shrinks', async () => {
    openToolHolderDialog();
    (dlg().querySelector('#tool-holder-new') as HTMLButtonElement).click();
    await flush();
    (dlg().querySelector('#tool-holder-add-segment') as HTMLButtonElement).click();
    await flush();
    const name = (dlg().querySelector('#tool-holder-name') as HTMLInputElement).value;
    const bottoms = () => {
      const body = splitFlange(getToolHolders().find(h => h.name == name)!.segments).body;
      // stored bottom-up lengths -> flange-down bottom distances
      const lens = body.map(s => s.heightMm).reverse();
      return lens.map((_, i) => lens.slice(0, i + 1).reduce((a, b) => a + b, 0));
    };
    expect(bottoms()).toEqual([25, 45, 55]);

    // Segment 1 down to 50 eats the 45 mm ring; the 55 mm nose keeps its bottom and shrinks to 5 mm
    segPills()[0].click();
    commitField('#tool-holder-seg-at', '50');
    await flush();
    expect(errorBanner().textContent).toBe('');
    expect(bottoms()).toEqual([50, 55]);
    expect(segPills()).toHaveLength(2);
    expect(segPills()[0].classList.contains('btnOn')).toBe(true);
    expect(fieldValue('#tool-holder-seg-at')).toBe('50');

    // Past the last segment: it becomes the nose and the holder gets longer
    commitField('#tool-holder-seg-at', '70');
    await flush();
    expect(bottoms()).toEqual([70]);

    // Moving a bottom up past the segment above absorbs it as well
    (dlg().querySelector('#tool-holder-add-segment') as HTMLButtonElement).click();
    await flush();
    expect(bottoms()).toEqual([70, 80]);
    commitField('#tool-holder-seg-at', '60');
    await flush();
    expect(bottoms()).toEqual([60]);
    expect(segPills()).toHaveLength(1);
  });

  test('[R290] unit switch (G21 <-> G20) reformats exact mm drafts without drift while keeping the selected segment', async () => {
    const res = await saveToolHolder({
      id: 'inch-test',
      name: 'Inch Test',
      style: 'custom',
      segments: [
        {heightMm: 22.5, bottomDiameterMm: 25.4, topDiameterMm: 25.4, finish: 'steel'},
        {heightMm: 31, bottomDiameterMm: 50.8, topDiameterMm: 50.8, finish: 'dark'},
      ],
    });
    expect(res.ok).toBe(true);

    openToolHolderDialog('inch-test');
    segPills()[1].click();
    expect(fieldValue('#tool-holder-seg-at')).toBe('53.5');

    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
    expect(segPills()[1].classList.contains('btnOn')).toBe(true);
    expect(fieldValue('#tool-holder-seg-at')).toBe('2.1063');
    expect(fieldValue('#tool-holder-seg-bottom')).toBe('1');

    // Re-entering the shown inch value changes nothing; editing a diameter keeps the exact mm lengths
    const saveSpy = jest.spyOn(toolsMod, 'saveToolHolder');
    commitField('#tool-holder-seg-at', '2.1063');
    expect(saveSpy).not.toHaveBeenCalled();
    commitField('#tool-holder-seg-bottom', '1.5');
    await flush();
    expect(getToolHolder('inch-test')!.segments).toEqual([
      {heightMm: 22.5, bottomDiameterMm: 38.1, topDiameterMm: 25.4, finish: 'steel'},
      {heightMm: 31, bottomDiameterMm: 50.8, topDiameterMm: 50.8, finish: 'dark'},
    ]);
  });

  test('[R290] drives ToolHolderViewer3D when WebGL is available, maps the selected pill to its stored segment, and disposes it on close', async () => {
    const setHolder = jest.fn();
    const setSelection = jest.fn();
    const dispose = jest.fn();
    let onSelectSegment: ((idx: number) => void) | undefined;
    jest.spyOn(viewer3dMod, 'ToolHolderViewer3D').mockImplementation(((_el: any, opts?: any) => {
      onSelectSegment = opts?.onSelectSegment;
      return {setHolder, setSelection, dispose, resize: jest.fn(), fitCamera: jest.fn(), render: jest.fn()};
    }) as any);

    openToolHolderDialog('er16');
    expect(setHolder).toHaveBeenCalledTimes(1);
    // [R290] pill 1 (under the flange) is stored body segment 3 of ER16's 4 (bottom-up from the nose)
    expect(setHolder.mock.calls[0][1]).toMatchObject({bodyCount: 4, selectedSegmentIndex: 3});

    // Selecting a segment from 3D viewport updates pills and calls setSelection with the stored index
    onSelectSegment!(1);
    expect(segPills()[2].classList.contains('btnOn')).toBe(true);
    expect(setSelection).toHaveBeenCalledWith(1);
    segPills()[3].click();
    expect(setSelection).toHaveBeenLastCalledWith(0);
    segPills()[2].click();

    // Re-selecting same segment or out-of-range segment is a no-op
    setSelection.mockClear();
    onSelectSegment!(1);
    onSelectSegment!(-1);
    onSelectSegment!(999);
    expect(setSelection).not.toHaveBeenCalled();

    closeModal('');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  test('queues overlapping auto-saves and surfaces saveToolHolder failures', async () => {
    let resolveFirst!: (v: any) => void;
    const realSave = toolsMod.saveToolHolder;
    const saveSpy = jest.spyOn(toolsMod, 'saveToolHolder')
        .mockImplementationOnce(() => new Promise(r => { resolveFirst = r; }))
        .mockImplementationOnce(async () => ({ok: false as const, error: 'Storage full'}))
        .mockImplementation(realSave);

    openToolHolderDialog();
    (dlg().querySelector('#tool-holder-new') as HTMLButtonElement).click();

    // Edit name while first save is in flight -> queues a second save
    const nameInput = dlg().querySelector('#tool-holder-name') as HTMLInputElement;
    nameInput.value = 'Queued Name';
    nameInput.dispatchEvent(new Event('input'));
    nameInput.dispatchEvent(new Event('change'));

    resolveFirst({ok: true, holder: {id: 'custom-holder', name: 'Custom holder', segments: []}});
    await flush();
    await flush();

    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(errorBanner().textContent).toBe('Storage full');
    expect(errorBanner().style.display).toBe('block');
  });

  test('ProgramLocked disables all editing controls and blocks edits', async () => {
    openToolHolderDialog();
    (dlg().querySelector('#tool-holder-new') as HTMLButtonElement).click();
    await flush();

    processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
    expect((dlg().querySelector('#tool-holder-new') as HTMLButtonElement).disabled).toBe(true);
    expect((dlg().querySelector('#tool-holder-from-photo') as HTMLButtonElement).disabled).toBe(true);
    expect((dlg().querySelector('#tool-holder-duplicate') as HTMLButtonElement).disabled).toBe(true);
    expect((dlg().querySelector('#tool-holder-delete') as HTMLButtonElement).disabled).toBe(true);
    expect((dlg().querySelector('#tool-holder-flange') as HTMLButtonElement).disabled).toBe(true);
    expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).disabled).toBe(true);
    expect((dlg().querySelector('#tool-holder-add-segment') as HTMLButtonElement).disabled).toBe(true);
    expect((dlg().querySelector('#tool-holder-seg-at') as HTMLButtonElement).disabled).toBe(true);
    expect((dlg().querySelector('#tool-holder-seg-finish') as HTMLSelectElement).disabled).toBe(true);

    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    expect((dlg().querySelector('#tool-holder-new') as HTMLButtonElement).disabled).toBe(false);
    expect((dlg().querySelector('#tool-holder-flange') as HTMLButtonElement).disabled).toBe(false);
  });

  test('[R269] [R290] photo import handles missing key, success, error, and abort on dialog close', async () => {
    const keySpy = jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('');
    jest.spyOn(preferences, 'geminiModel').mockReturnValue('gemini-4-hydrogen');

    openToolHolderDialog();
    const photoBtn = dlg().querySelector('#tool-holder-from-photo') as HTMLButtonElement;
    const photoInput = dlg().querySelector('#tool-holder-photo-input') as HTMLInputElement;
    const clickSpy = jest.spyOn(photoInput, 'click').mockImplementation(() => {});

    // No API key -> error banner, no file picker
    photoBtn.click();
    expect(clickSpy).not.toHaveBeenCalled();
    expect(errorBanner().textContent).toContain('Gemini API key');

    // With API key -> opens file picker
    keySpy.mockReturnValue('AIzaTestKey');
    photoBtn.click();
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // Prepare fails with string rejection -> shows error and resets button
    (preparePhotoForGemini as jest.Mock).mockRejectedValueOnce('Corrupt image');
    const file = new File([new Uint8Array([1, 2])], 'h.jpg', {type: 'image/jpeg'});
    Object.defineProperty(photoInput, 'files', {configurable: true, value: [file]});
    photoInput.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    expect(errorBanner().textContent).toBe('Corrupt image');
    expect(photoBtn.disabled).toBe(false);

    // Successful import creates and saves custom holder
    (preparePhotoForGemini as jest.Mock).mockResolvedValueOnce({base64: 'AAA', mimeType: 'image/jpeg'});
    (extractHolderFromPhoto as jest.Mock).mockResolvedValueOnce({
      name: 'Photo ER20',
      style: 'collet',
      segments: [
        {heightMm: 30, bottomDiameterMm: 34, topDiameterMm: 34, finish: 'nut'},
        {heightMm: 12, bottomDiameterMm: 30, topDiameterMm: 44.45, finish: 'steel'},
      ],
    });
    Object.defineProperty(photoInput, 'files', {configurable: true, value: [file]});
    photoInput.dispatchEvent(new Event('change'));
    await flush();
    await flush();
    expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('Photo ER20');
    // [R290] the imported body is listed from the flange face down: pill 1 is the Ø30→44.45 body, pill 2 the nut
    expect([dlg().querySelector('#tool-holder-seg-at .numFieldInlineValue')!.textContent,
      dlg().querySelector('#tool-holder-seg-bottom .numFieldInlineValue')!.textContent]).toEqual(['12', '30']);
    segPills()[1].click();
    expect(dlg().querySelector('#tool-holder-seg-at .numFieldInlineValue')!.textContent).toBe('42');
    expect(getToolHolders().some(h => h.name == 'Photo ER20')).toBe(true);

    // Closing dialog while photo extraction is in flight aborts cleanly
    let capturedSignal: AbortSignal | undefined;
    (preparePhotoForGemini as jest.Mock).mockResolvedValueOnce({base64: 'BBB', mimeType: 'image/jpeg'});
    (extractHolderFromPhoto as jest.Mock).mockImplementationOnce(({signal}: {signal: AbortSignal}) => {
      capturedSignal = signal;
      return new Promise((_res, rej) => {
        signal.addEventListener('abort', () => rej(Object.assign(new Error('Aborted'), {name: 'AbortError'})));
      });
    });
    Object.defineProperty(photoInput, 'files', {configurable: true, value: [file]});
    photoInput.dispatchEvent(new Event('change'));
    await flush();
    expect(photoBtn.disabled).toBe(true);
    closeModal('');
    expect(capturedSignal?.aborted).toBe(true);
    await flush();
  });

  describe('[R294] [R295] [R296] Dropbox export/import', () => {
    const dbx = dropbox as unknown as Record<'connected' | 'download' | 'overwriteFile', jest.Mock>;
    const exportBtn = () => dlg().querySelector('#tool-holders-export') as HTMLButtonElement;
    const importBtn = () => dlg().querySelector('#tool-holders-import') as HTMLButtonElement;
    const notice = () => dlg().querySelector('#tool-holder-notice') as HTMLElement;
    const confirmButton = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent == label);
    const seg = {heightMm: 30, bottomDiameterMm: 32, topDiameterMm: 32, finish: 'nut'};
    const file = (holders: unknown[]) => ({
      bytes: new TextEncoder().encode(JSON.stringify({version: 1, exportedAt: '2026-12-24T00:00:00Z', holders})),
      path: '/TouchNC/holders.json', name: 'holders.json', rev: '1',
    });
    const library = () => getToolHolders().map(h => JSON.stringify(h)).sort();

    beforeEach(() => dbx.connected.mockReturnValue(true));
    afterEach(() => dbx.connected.mockReturnValue(false));

    test('[E274] [R296] buttons sit after Duplicate/Delete; disabled without Dropbox, while locked, and while a transfer runs', async () => {
      dbx.connected.mockReturnValue(false);
      openToolHolderDialog('er16');
      const row2 = [...dlg().querySelectorAll('.toolHoldersListActionsRow')][1];
      expect([...row2.querySelectorAll('button')].map(b => b.id))
          .toEqual(['tool-holder-duplicate', 'tool-holder-delete', 'tool-holders-export', 'tool-holders-import']);
      expect(exportBtn().disabled).toBe(true);
      expect(importBtn().disabled).toBe(true);
      expect(exportBtn().title).toBe('Connect Dropbox in Preferences');
      expect(importBtn().title).toBe('Connect Dropbox in Preferences');
      exportBtn().click();
      expect(dbx.overwriteFile).not.toHaveBeenCalled();
      closeModal('');

      dbx.connected.mockReturnValue(true);
      openToolHolderDialog('er16');
      expect(exportBtn().disabled).toBe(false);
      expect(exportBtn().title).toBe('Export holders to Dropbox');
      expect(importBtn().title).toBe('Import holders from Dropbox');

      let finish!: () => void;
      dbx.overwriteFile.mockReturnValue(new Promise<void>(r => finish = r));
      exportBtn().click();
      expect(exportBtn().disabled).toBe(true);
      expect(importBtn().disabled).toBe(true);
      expect(exportBtn().classList.contains('toolHoldersIconBtnBusy')).toBe(true);
      expect(exportBtn().title).toBe('Exporting\u2026');
      finish();
      await flush();
      expect(exportBtn().disabled).toBe(false);
      expect(exportBtn().classList.contains('toolHoldersIconBtnBusy')).toBe(false);

      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      expect(exportBtn().disabled).toBe(true);
      expect(importBtn().disabled).toBe(true);
      importBtn().click();
      expect(dbx.download).not.toHaveBeenCalled();
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    });

    test('[E271] [R294] [M70] Export uploads the whole library and confirms; a failure shows the error', async () => {
      dbx.overwriteFile.mockResolvedValue({});
      openToolHolderDialog('er16');
      // [R294] Order: a pending (debounced) rename is saved before the library is exported
      const nameInput = dlg().querySelector('#tool-holder-name') as HTMLInputElement;
      nameInput.value = 'ER16 renamed';
      nameInput.dispatchEvent(new Event('input'));
      exportBtn().click();
      await flush();
      expect(dbx.overwriteFile).toHaveBeenCalledWith('/TouchNC/holders.json', expect.anything());
      const js = JSON.parse(new TextDecoder().decode(dbx.overwriteFile.mock.calls[0][1]));
      expect(js).toMatchObject({version: 1, exportedAt: expect.any(String)});
      expect(js.holders).toEqual(getToolHolders());
      expect(js.holders.find((h: {id: string}) => h.id == 'er16').name).toBe('ER16 renamed');
      expect(notice().textContent).toBe(`Exported ${getToolHolders().length} holders to Dropbox`);
      expect(notice().style.display).toBe('block');

      dbx.overwriteFile.mockRejectedValueOnce(new DropboxError('insufficient_space', 409));
      exportBtn().click();
      await flush();
      expect(errorBanner().textContent).toBe('Cannot export holders to Dropbox: insufficient_space');
      expect(notice().style.display).toBe('none');
    });

    test('[E272] [R295] [M70] Import confirms with counts, merges by ID (nothing deleted) in one write and keeps the selection', async () => {
      const before = getToolHolders().length;
      dbx.download.mockResolvedValue(file([
        {id: 'er16', name: 'ER16 imported', segments: [seg]},
        {id: 'my-shrink', name: 'My shrink', segments: [seg]},
      ]));
      openToolHolderDialog('er16');
      (writeFile as jest.Mock).mockClear();
      importBtn().click();
      await flush();
      expect(dbx.download).toHaveBeenCalledWith('/TouchNC/holders.json');
      expect(document.body.textContent).toContain(
          'Import 2 holders from Dropbox? 1 will replace existing holders with the same ID.');
      expect(getToolHolder('my-shrink')).toBeUndefined();
      confirmButton('Import')!.click();
      await flush();
      expect(getToolHolders()).toHaveLength(before + 1);
      expect(getToolHolder('er16')?.name).toBe('ER16 imported');
      expect(getToolHolder('er32')).toBeDefined();
      expect(writeFile).toHaveBeenCalledTimes(1);
      expect(notice().textContent).toBe('Imported 2 holders (1 replaced)');
      // the selected holder stays selected and shows the imported version
      expect(dlg().querySelector('[data-holder-id="er16"]')!.classList.contains('toolHoldersListRowSelected')).toBe(true);
      expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('ER16 imported');
      expect(dlg().querySelector('[data-holder-id="my-shrink"]')).not.toBeNull();
    });

    test('[R295] Cancel in the confirmation changes nothing', async () => {
      dbx.download.mockResolvedValue(file([{id: 'new-one', name: 'New one', segments: [seg]}]));
      openToolHolderDialog('er16');
      const lib = library();
      (writeFile as jest.Mock).mockClear();
      importBtn().click();
      await flush();
      expect(document.body.textContent).toContain('Import 1 holder from Dropbox?');
      expect(document.body.textContent).not.toContain('will replace');
      confirmButton('Cancel')!.click();
      await flush();
      expect(library()).toEqual(lib);
      expect(writeFile).not.toHaveBeenCalled();
      expect(dlg()).toBeTruthy();
    });

    test('[E273] [R295] [M70] a missing file, invalid JSON or invalid holders show an error and change nothing', async () => {
      openToolHolderDialog('er16');
      const lib = library();
      (writeFile as jest.Mock).mockClear();
      dbx.download.mockRejectedValueOnce(new DropboxError('path/not_found/..', 409));
      importBtn().click();
      await flush();
      expect(errorBanner().textContent).toBe('No holders.json in Dropbox \u2014 export first');

      dbx.download.mockResolvedValueOnce({...file([]), bytes: new TextEncoder().encode('{')});
      importBtn().click();
      await flush();
      expect(errorBanner().textContent).toBe('Invalid holders.json: not JSON');

      dbx.download.mockResolvedValueOnce(file([{id: 'ok', name: 'OK', segments: [seg]}, {id: 'bad', name: 'Bad', segments: []}]));
      importBtn().click();
      await flush();
      expect(errorBanner().textContent).toBe('Invalid holders.json: holder 2 is invalid');

      dbx.download.mockRejectedValueOnce(new DropboxError('Dropbox is not connected', 0));
      importBtn().click();
      await flush();
      expect(errorBanner().textContent).toBe('Cannot import holders from Dropbox: Dropbox is not connected');

      expect(confirmButton('Import')).toBeUndefined();
      expect(library()).toEqual(lib);
      expect(writeFile).not.toHaveBeenCalled();
    });

    test('[R295] [R61.1] a lock engaging before the confirmation drops the import', async () => {
      dbx.download.mockResolvedValue(file([{id: 'new-one', name: 'New one', segments: [seg]}]));
      openToolHolderDialog('er16');
      importBtn().click();
      await flush();
      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      confirmButton('Import')!.click();
      await flush();
      expect(getToolHolder('new-one')).toBeUndefined();
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    });
  });

  describe('[R285] phone capture', () => {
    const URL1 = 'http://Petrus-Mac.local:8765/c/0123456789abcdef0123456789abcdef';
    const IP1 = 'http://192.168.1.23:8765/c/0123456789abcdef0123456789abcdef';
    const URL2 = 'http://Petrus-Mac.local:8765/c/fedcba9876543210fedcba9876543210';
    const JPEG = {name: 'phone-20261223-182431.jpg', mime: 'image/jpeg', bytes: new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9])};
    let photoCb: ((p: any) => any) | undefined;
    let bridge: { start: jest.Mock, rotate: jest.Mock, stop: jest.Mock, onPhoto: jest.Mock, unsubscribe: jest.Mock };
    let cleanup: () => void = () => {};
    const phoneBtn = () => dlg().querySelector('#tool-holder-from-phone') as HTMLButtonElement | null;
    const phonePanel = () => dlg().querySelector('#tool-holder-phone-panel') as HTMLElement;
    const cancelBtn = () => dlg().querySelector('#tool-holder-phone-cancel') as HTMLButtonElement;
    const phoneStatus = () => dlg().querySelector('#tool-holder-phone-status')!.textContent;
    const qrSize = () => dlg().querySelector('#tool-holder-phone-qr svg')!.getAttribute('viewBox');
    const pendingExtract = () => {
      let finish: (v: unknown) => void = () => {};
      (preparePhotoForGemini as jest.Mock).mockResolvedValueOnce({base64: 'AAA', mimeType: 'image/jpeg'});
      (extractHolderFromPhoto as jest.Mock).mockImplementationOnce(() => new Promise(r => {
        finish = r;
      }));
      return (name: string) => finish({
        name, flange: 'CAT40', style: 'collet',
        segments: [{heightMm: 30, bottomDiameterMm: 42, topDiameterMm: 42, finish: 'nut'}],
      });
    };

    beforeEach(() => {
      photoCb = undefined;
      const unsubscribe = jest.fn();
      bridge = {
        start: jest.fn(async () => ({ok: true, url: URL1, addresses: [IP1]})),
        rotate: jest.fn(async () => ({ok: true, url: URL2, addresses: []})),
        stop: jest.fn(async () => true),
        onPhoto: jest.fn((cb: (p: any) => any) => {
          photoCb = cb;
          return unsubscribe;
        }),
        unsubscribe,
      };
      (window as any).touchncPhoneCapture = bridge;
      cleanup = initPhoneCapture();
    });

    afterEach(() => {
      cleanup();
      delete (window as any).touchncPhoneCapture;
    });

    test('[E253] [R285] the Phone button is absent without the Electron bridge', () => {
      delete (window as any).touchncPhoneCapture;
      openToolHolderDialog();
      expect(phoneBtn()).toBeNull();
      expect(dlg().querySelector('#tool-holder-phone-panel')).toBeNull();
      expect(dlg().querySelector('#tool-holder-from-photo')).not.toBeNull();
      expect(dlg().querySelector('#tool-holder-new')!.classList.contains('toolHoldersNewWide')).toBe(false);
    });

    test('[E252] [R285] [M67] Phone toggles the QR panel (no Done) and imports a received photo through the Photo path', async () => {
      const keySpy = jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('');
      jest.spyOn(preferences, 'geminiModel').mockReturnValue('gemini-4-hydrogen');
      openToolHolderDialog();
      expect(bridge.onPhoto).toHaveBeenCalledTimes(1);  // subscribed once at startup, not per dialog
      expect(phoneBtn()!.title).toBe('Take the holder photo with your phone');
      // Photo / Phone / + New sit at the right end of the dialog title line, no "Library" label.
      // Icon actions in two rows above the holder list
      const rows = [...dlg().querySelectorAll('#tool-holders-list-pane > #tool-holders-actions > .toolHoldersListActionsRow')];
      expect(rows.map(r => [...r.querySelectorAll('button')].map(b => b.id))).toEqual([
        ['tool-holder-from-photo', 'tool-holder-from-phone', 'tool-holder-new'],
        ['tool-holder-duplicate', 'tool-holder-delete', 'tool-holders-export', 'tool-holders-import'],
      ]);
      expect(rows.every(r => [...r.querySelectorAll('button')].every(b => b.querySelector('svg') && b.textContent == ''))).toBe(true);
      expect(dlg().textContent).not.toContain('Library');

      // [M66] no key: error, no receiver
      phoneBtn()!.click();
      await flush();
      expect(bridge.start).not.toHaveBeenCalled();
      expect(errorBanner().textContent).toBe('Add a Gemini API key in Preferences to import a holder from a photo.');
      expect(phonePanel().style.display).toBe('none');

      keySpy.mockReturnValue('AIzaTestKey');
      phoneBtn()!.click();
      await flush();
      expect(bridge.start).toHaveBeenCalledTimes(1);
      expect(phonePanel().style.display).toBe('flex');
      expect(dlg().querySelector('#tool-holder-phone-done')).toBeNull();
      expect(qrSize()).toBe('0 0 45 45');  // version 5 for the 63-byte Bonjour URL
      expect(dlg().querySelector('#tool-holder-phone-url')!.textContent).toBe(URL1);
      expect(dlg().querySelector('#tool-holder-phone-ip')!.textContent).toBe(IP1);
      expect(phonePanel().textContent).toContain('Scan once with your iPhone camera, then bookmark the page or add it'
          + ' to the Home Screen \u2014 phone and this computer must be on the same Wi-Fi');
      expect([...phonePanel().querySelectorAll('button')].map(b => b.textContent)).toEqual(['Cancel']);
      expect(cancelBtn().disabled).toBe(false);
      expect(phoneStatus()).toBe('Waiting for photo\u2026');
      expect(errorBanner().style.display).not.toBe('block');

      // tapping Phone again hides the panel; the receiver keeps running
      phoneBtn()!.click();
      await flush();
      expect(phonePanel().style.display).toBe('none');
      expect(bridge.start).toHaveBeenCalledTimes(1);
      phoneBtn()!.click();
      await flush();
      expect(phonePanel().style.display).toBe('flex');
      expect(bridge.start).toHaveBeenCalledTimes(2);

      // a photo arrives: accepted, the regular import runs with a File
      const finish = pendingExtract();
      expect(await photoCb!(JPEG)).toEqual({ok: true});
      expect(phoneStatus()).toBe('Recognizing\u2026');
      await flush();
      const file = (preparePhotoForGemini as jest.Mock).mock.calls[0][0] as File;
      expect(file).toBeInstanceOf(File);
      expect(file.name).toBe('phone-20261223-182431.jpg');
      expect(file.type).toBe('image/jpeg');
      expect(file.size).toBe(4);
      expect(phonePanel().style.display).toBe('flex');
      expect(phoneBtn()!.disabled).toBe(true);
      expect(cancelBtn().disabled).toBe(true);  // no cancelling once recognition started
      expect((dlg().querySelector('#tool-holder-from-photo') as HTMLButtonElement).title).toBe('Analyzing\u2026');
      // [M68] a second photo while recognizing is rejected
      expect(await photoCb!(JPEG)).toEqual({ok: false, reason: 'Still recognizing the previous photo'});
      expect(preparePhotoForGemini).toHaveBeenCalledTimes(1);
      finish('Phone ER25');
      await flush();
      await flush();
      expect(phonePanel().style.display).toBe('none');
      expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('Phone ER25');
      expect(getToolHolders().some(h => h.name == 'Phone ER25')).toBe(true);

      // closing the dialog keeps the persistent receiver
      closeModal('');
      expect(bridge.stop).not.toHaveBeenCalled();
      expect(bridge.unsubscribe).not.toHaveBeenCalled();
    });

    test('[E264] [R285] Cancel hides the QR panel and keeps the receiver running', async () => {
      jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('AIzaTestKey');
      openToolHolderDialog();
      phoneBtn()!.click();
      await flush();
      expect(phonePanel().style.display).toBe('flex');
      expect(dlg().querySelector('#tool-holder-phone-new-link')).toBeNull();
      expect(dlg().querySelector('#tool-holder-phone-off')).toBeNull();
      cancelBtn().click();
      await flush();
      expect(phonePanel().style.display).toBe('none');
      expect(bridge.stop).not.toHaveBeenCalled();
      expect(bridge.rotate).not.toHaveBeenCalled();
    });

    test('[E263] [R289] [R285] a photo arriving while the dialog is closed opens it and imports the photo', async () => {
      jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('AIzaTestKey');
      const finish = pendingExtract();
      expect(document.getElementById('tool-holders-dialog')).toBeNull();
      expect(await photoCb!(JPEG)).toEqual({ok: true});
      expect(dlg()).not.toBeNull();
      expect(getActiveModal()).not.toBeNull();
      await flush();
      expect(((preparePhotoForGemini as jest.Mock).mock.calls[0][0] as File).name).toBe('phone-20261223-182431.jpg');
      finish('Closed ER20');
      await flush();
      await flush();
      expect((dlg().querySelector('#tool-holder-name') as HTMLInputElement).value).toBe('Closed ER20');
    });

    test('[E263] [M68] [R289] [M66] photos are rejected while locked, behind another dialog, or without a Gemini key', async () => {
      const keySpy = jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('AIzaTestKey');
      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      expect(await photoCb!(JPEG)).toEqual({ok: false, reason: 'TouchNC is running a program \u2014 try again later'});
      expect(document.getElementById('tool-holders-dialog')).toBeNull();
      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');

      const other = document.createElement('div');
      document.body.append(other);
      pushModal(other, () => undefined);
      expect(await photoCb!(JPEG)).toEqual({ok: false, reason: 'Close the open dialog in TouchNC and try again'});
      expect(document.getElementById('tool-holders-dialog')).toBeNull();
      closeModal('');

      keySpy.mockReturnValue('');
      expect(await photoCb!(JPEG)).toEqual({ok: false, reason: 'Set the Gemini API key in TouchNC Preferences'});
      expect(errorBanner().textContent).toBe('Add a Gemini API key in Preferences to import a holder from a photo.');
      expect(preparePhotoForGemini).not.toHaveBeenCalled();
    });

    test('[R285] [M66] a failed start shows the error and no panel', async () => {
      jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('AIzaTestKey');
      bridge.start.mockResolvedValueOnce({
        ok: false, error: 'No Wi-Fi or LAN connection found. Connect this computer to the same Wi-Fi as your phone.',
      });
      openToolHolderDialog();
      phoneBtn()!.click();
      await flush();
      expect(errorBanner().textContent).toBe('No Wi-Fi or LAN connection found. Connect this computer to the same Wi-Fi as your phone.');
      expect(phonePanel().style.display).toBe('none');
      bridge.start.mockRejectedValueOnce(new Error('boom'));
      phoneBtn()!.click();
      await flush();
      expect(errorBanner().textContent).toBe('Cannot start the phone receiver: boom');
      expect(phonePanel().style.display).toBe('none');
    });

    test('[E253] [R285] [R61.1] ProgramLocked disables Phone and hides the panel; the receiver keeps running', async () => {
      jest.spyOn(preferences, 'geminiApiKey').mockReturnValue('AIzaTestKey');
      openToolHolderDialog();
      phoneBtn()!.click();
      await flush();
      expect(phonePanel().style.display).toBe('flex');

      processMachineState('<Run|MPos:0,0,0|FS:100,0|WCO:0,0,0>');
      expect(phoneBtn()!.disabled).toBe(true);
      expect(phonePanel().style.display).toBe('none');
      expect(bridge.stop).not.toHaveBeenCalled();
      phoneBtn()!.click();
      await flush();
      expect(bridge.start).toHaveBeenCalledTimes(1);

      processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
      expect(phoneBtn()!.disabled).toBe(false);
      phoneBtn()!.click();
      await flush();
      expect(bridge.start).toHaveBeenCalledTimes(2);
      expect(phonePanel().style.display).toBe('flex');
    });
  });
});

