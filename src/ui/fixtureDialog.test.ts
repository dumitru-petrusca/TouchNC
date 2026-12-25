jest.mock('../http/http', () => ({
  ...jest.requireActual('../http/http'),
  sendHttpRequest: jest.fn(() => Promise.reject(new Error('404'))),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../http/connection', () => ({
  ...jest.requireActual('../http/connection'),
  isOffline: jest.fn(() => false),
}));
jest.mock('./numpad', () => ({
  NumpadType: {INTEGER: 0, FLOAT: 1, IP: 2},
  Numpad: jest.fn(),
}));
jest.mock('./fixtureViewer3d', () => ({
  FixtureViewer3D: jest.fn().mockImplementation(() => ({setFixture: jest.fn(), dispose: jest.fn()})),
}));
jest.mock('../fs/dropboxdialog', () => ({
  dropbox: {connected: jest.fn(() => false), download: jest.fn(), overwriteFile: jest.fn()},
}));

import './ui';
import './button';
import {Numpad} from './numpad';
import {processMachineState} from '../machine/machine';
import {processModal} from '../machine/modal';
import {closeModal, getActiveModal} from '../dialog/modaldlg';
import {fixturesButton, openFixturesDialog} from './fixtureDialog';
import {FixtureViewer3D} from './fixtureViewer3d';
import {getFixture, getFixtures, setFixturesForTests} from '../cam/fixtureLibrary';
import {dropbox} from '../fs/dropboxdialog';
import {writeFile} from '../http/http';

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));
Object.assign(globalThis, {TextEncoder: require('util').TextEncoder, TextDecoder: require('util').TextDecoder});

const flush = () => new Promise(r => setTimeout(r, 0));
const numpadCalls = () => (Numpad as unknown as jest.Mock).mock.calls;
const dlg = () => document.getElementById('fixtures-dialog')!;
const q = <T extends HTMLElement>(sel: string) => dlg().querySelector(sel) as T;
const errorBanner = () => q<HTMLElement>('#fixture-error');
const notice = () => q<HTMLElement>('#fixture-notice');
const fieldValue = (id: string) => q<HTMLElement>(`${id} .numFieldInlineValue`).textContent;
const rows = () => [...dlg().querySelectorAll<HTMLButtonElement>('#fixtures-list [data-fixture-id]')];
const commitField = (id: string, value: string) => {
  q<HTMLButtonElement>(id).click();
  (numpadCalls().at(-1)![2] as (v: string) => void)(value);
};
const confirmButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent == label);
const dbx = dropbox as unknown as Record<'connected' | 'download' | 'overwriteFile', jest.Mock>;
const viewer = () => (FixtureViewer3D as unknown as jest.Mock).mock.results.at(-1)!.value as { setFixture: jest.Mock };

describe('[U97] [R309] Fixtures dialog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
    setFixturesForTests();
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
    dbx.connected.mockReturnValue(false);
  });

  afterEach(() => {
    while (getActiveModal() != null) closeModal('');
    document.body.innerHTML = '';
    setFixturesForTests();
  });

  test('[E299] [R309] [U97] opens on the setup\'s Kurt 6": sorted list, Type and sizes in active units, 3D preview', () => {
    openFixturesDialog('kurt-6');
    expect(dlg()).not.toBeNull();
    expect(dlg().textContent).toContain('Fixtures');
    expect(rows().map(r => r.dataset.fixtureId)).toEqual(['3-jaw-100mm', '4-jaw-100mm', 'kurt-4', 'kurt-6']);
    expect(rows()[3].classList.contains('fixturesListRowSelected')).toBe(true);
    expect(q<HTMLInputElement>('#fixture-name').value).toBe('Kurt 6"');
    expect(q<HTMLSelectElement>('#fixture-type').value).toBe('kurt');
    expect([...q<HTMLSelectElement>('#fixture-type').options].map(o => o.textContent)).toEqual(['Kurt vise', 'Plain vise']);
    expect(fieldValue('#fixture-jaw-width')).toBe('152.4 mm');
    expect(fieldValue('#fixture-jaw-height')).toBe('44.45 mm');
    expect(fieldValue('#fixture-max-opening')).toBe('228 mm');
    expect(fieldValue('#fixture-body-length')).toBe('394.8 mm');
    expect(fieldValue('#fixture-base-height')).toBe('8.71 mm');
    expect(viewer().setFixture).toHaveBeenLastCalledWith(expect.objectContaining({id: 'kurt-6'}), expect.any(Boolean));
    // icon-only actions in two rows; no Save button
    expect(dlg().querySelectorAll('#fixtures-actions > div')).toHaveLength(2);
    expect(['fixture-new-vise', 'fixture-new-chuck', 'fixture-duplicate', 'fixture-delete', 'fixtures-export', 'fixtures-import']
        .every(id => q(`#${id}`) && !q(`#${id}`).textContent)).toBe(true);
    expect(q('#fixture-delete').classList.contains('btnDanger')).toBe(true);
    expect([...dlg().querySelectorAll('button')].some(b => b.textContent == 'Save')).toBe(false);
    // inch mode shows inches
    closeModal('');
    processModal('[GC:G0 G54 G17 G20 G90 G94 M5 M9 T1 F0 S0]');
    openFixturesDialog('kurt-4');
    expect(fieldValue('#fixture-jaw-width')).toBe('4 in');
    processModal('[GC:G0 G54 G17 G21 G90 G94 M5 M9 T1 F0 S0]');
  });

  test('[E299] [R309] edits save at once; New chuck, Duplicate, Delete and Type change the library', async () => {
    openFixturesDialog('kurt-6');
    commitField('#fixture-jaw-width', '150');
    await flush();
    expect(getFixture('kurt-6')!.jawWidthMm).toBe(150);
    expect(writeFile).toHaveBeenCalledWith('fixtures.json', expect.stringContaining('"jawWidthMm": 150'));
    expect(fieldValue('#fixture-jaw-width')).toBe('150 mm');
    // rename after typing
    const name = q<HTMLInputElement>('#fixture-name');
    name.value = 'Shop vise';
    name.dispatchEvent(new Event('input'));
    name.dispatchEvent(new Event('change'));
    await flush();
    expect(getFixture('kurt-6')!.name).toBe('Shop vise');
    expect(rows().map(r => r.textContent)).toContain('Shop vise');
    // type within the kind
    const type = q<HTMLSelectElement>('#fixture-type');
    type.value = 'plain';
    type.dispatchEvent(new Event('change'));
    await flush();
    expect((getFixture('kurt-6') as any).style).toBe('plain');
    // New chuck
    q<HTMLButtonElement>('#fixture-new-chuck').click();
    await flush();
    const chuck = getFixtures().find(f => f.name == 'Custom chuck')!;
    expect(chuck).toMatchObject({kind: 'chuck', jawCount: 3, bodyDiameterMm: 100});
    expect(q<HTMLInputElement>('#fixture-name').value).toBe('Custom chuck');
    expect(fieldValue('#fixture-body-diameter')).toBe('100 mm');
    expect(fieldValue('#fixture-jaw-height')).toBe('Auto');
    commitField('#fixture-jaw-height', '12');
    await flush();
    expect(getFixture(chuck.id)!.jawHeightMm).toBe(12);
    commitField('#fixture-jaw-height', '0');
    await flush();
    expect(getFixture(chuck.id)!.jawHeightMm).toBeUndefined();
    const steps = q<HTMLSelectElement>('#fixture-jaw-steps');
    steps.value = '3';
    steps.dispatchEvent(new Event('change'));
    await flush();
    expect((getFixture(chuck.id) as any).jawSteps).toBe(3);
    // Duplicate, then Delete selects the neighbour
    q<HTMLButtonElement>('#fixture-duplicate').click();
    await flush();
    expect(getFixtures().some(f => f.name == 'Custom chuck copy')).toBe(true);
    q<HTMLButtonElement>('#fixture-new-vise').click();
    await flush();
    expect(getFixtures().find(f => f.name == 'Custom vise')).toMatchObject({kind: 'vise', jawWidthMm: 101.6});
    const n = getFixtures().length;
    q<HTMLButtonElement>('#fixture-delete').click();
    await flush();
    expect(getFixtures()).toHaveLength(n - 1);
    expect(getFixtures().some(f => f.name == 'Custom vise')).toBe(false);
    expect(q<HTMLInputElement>('#fixture-name').value).not.toBe('');
  });

  test('[E300] [R309] [M79] invalid sizes and empty names show the error and keep the old value', async () => {
    openFixturesDialog('kurt-6');
    commitField('#fixture-jaw-height', '0');
    expect(errorBanner().textContent).toBe('Jaw height must be more than 0 mm.');
    expect(getFixture('kurt-6')!.jawHeightMm).toBe(44.45);
    expect(fieldValue('#fixture-jaw-height')).toBe('44.45 mm');
    commitField('#fixture-body-height', '40');
    expect(errorBanner().textContent).toBe('Body height must be more than 44.45 mm.');
    expect((getFixture('kurt-6') as any).bodyHeightMm).toBe(88);
    commitField('#fixture-base-width', '100');
    expect(errorBanner().textContent).toBe('Flange width must be more than 160.4 mm.');
    const name = q<HTMLInputElement>('#fixture-name');
    name.value = '  ';
    name.dispatchEvent(new Event('input'));
    name.dispatchEvent(new Event('change'));
    await flush();
    expect(errorBanner().textContent).toBe('Enter a fixture name.');
    expect(getFixture('kurt-6')!.name).toBe('Kurt 6"');
  });

  test('[E304] [R312] [R309] Dropbox buttons need a connection; Run locks every action', () => {
    openFixturesDialog();
    expect(q<HTMLButtonElement>('#fixtures-export').disabled).toBe(true);
    expect(q<HTMLButtonElement>('#fixtures-import').title).toBe('Connect Dropbox in Preferences');
    closeModal('');
    dbx.connected.mockReturnValue(true);
    openFixturesDialog();
    expect(q<HTMLButtonElement>('#fixtures-export').disabled).toBe(false);
    expect(q<HTMLButtonElement>('#fixtures-export').title).toBe('Export fixtures to Dropbox');
    processMachineState('<Run|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    for (const id of ['fixture-new-vise', 'fixture-new-chuck', 'fixture-duplicate', 'fixture-delete', 'fixtures-export', 'fixtures-import']) {
      expect(q<HTMLButtonElement>(`#${id}`).disabled).toBe(true);
    }
    expect(q<HTMLInputElement>('#fixture-name').disabled).toBe(true);
    const btn = fixturesButton();
    expect(btn.id).toBe('cam-fixtures-btn');
    expect(btn.disabled).toBe(true);
    processMachineState('<Idle|MPos:0,0,0|FS:0,0|WCO:0,0,0>');
    expect(btn.disabled).toBe(false);
  });

  test('[E301] [R310] [M80] Export confirms, then uploads the library and shows the notice', async () => {
    dbx.connected.mockReturnValue(true);
    dbx.overwriteFile.mockResolvedValue({});
    openFixturesDialog();
    q<HTMLButtonElement>('#fixtures-export').click();
    expect(document.body.textContent).toContain('Export 4 fixtures to Dropbox? This replaces /TouchNC/fixtures.json.');
    confirmButton('Export')!.click();
    await flush();
    expect(dbx.overwriteFile).toHaveBeenCalledWith('/TouchNC/fixtures.json', expect.anything());
    expect(JSON.parse(new TextDecoder().decode(dbx.overwriteFile.mock.calls[0][1])).fixtures).toHaveLength(4);
    expect(notice().textContent).toBe('Exported 4 fixtures to Dropbox');
    dbx.overwriteFile.mockRejectedValueOnce(new Error('offline'));
    q<HTMLButtonElement>('#fixtures-export').click();
    confirmButton('Export')!.click();
    await flush();
    expect(errorBanner().textContent).toBe('Cannot export fixtures to Dropbox: offline');
  });

  test('[E302] [R311] [M80] Import confirms with counts and merges by ID; a missing file says to export first', async () => {
    dbx.connected.mockReturnValue(true);
    const k6 = {...getFixture('kurt-6')!, jawWidthMm: 150};
    const soft = {...getFixture('kurt-4')!, id: 'soft-jaws', name: 'Soft jaws'};
    dbx.download.mockResolvedValueOnce({bytes: new TextEncoder().encode(JSON.stringify({version: 1, exportedAt: 'x', fixtures: [k6, soft]}))});
    openFixturesDialog('kurt-6');
    (writeFile as jest.Mock).mockClear();
    q<HTMLButtonElement>('#fixtures-import').click();
    await flush();
    expect(document.body.textContent).toContain('Import 2 fixtures from Dropbox? 1 will replace existing fixtures with the same ID.');
    confirmButton('Import')!.click();
    await flush();
    expect(getFixtures()).toHaveLength(5);
    expect(getFixture('kurt-6')!.jawWidthMm).toBe(150);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(notice().textContent).toBe('Imported 2 fixtures (1 replaced)');
    expect(fieldValue('#fixture-jaw-width')).toBe('150 mm');
    const {DropboxError} = jest.requireActual('../fs/dropbox');
    dbx.download.mockRejectedValueOnce(new DropboxError('path/not_found/', 409));
    q<HTMLButtonElement>('#fixtures-import').click();
    await flush();
    expect(errorBanner().textContent).toBe('No fixtures.json in Dropbox \u2014 export first');
    dbx.download.mockResolvedValueOnce({bytes: new TextEncoder().encode('{')});
    q<HTMLButtonElement>('#fixtures-import').click();
    await flush();
    expect(errorBanner().textContent).toBe('Invalid fixtures.json: not JSON');
    expect(getFixtures()).toHaveLength(5);
  });
});
