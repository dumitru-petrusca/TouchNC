export {};

jest.mock('../http/http', () => ({
  GET_TOOL_TABLE_CMD: '$TT', GET_PARSER_STATE_CMD: '$G',
  serverUrl: jest.fn(() => 'http://mill-a'),
  sendCommandAndGetStatus: jest.fn(async () => {}),
  sendHttpRequest: jest.fn(async () => '{"version":1,"tools":{}}'),
  writeFile: jest.fn(async () => ({ok: true})),
}));
jest.mock('../messages/messages', () => ({messages: {warning: jest.fn(), info: jest.fn(), error: jest.fn()}}));
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const table = '[TOOLS:' + ['1,6mm flat,0', '2,3mm ball,-2.5', ...Array.from({length: 13}, (_, i) => `${i + 3},--,0`)]
    .join(';') + ']';
const holder = {id: 'my-shrink', name: 'My shrink', segments: [{heightMm: 30, bottomDiameterMm: 20, topDiameterMm: 24}]};

function start() {
  jest.resetModules();
  const tools = require('./tools') as typeof import('./tools');
  const connection = require('../http/connection') as typeof import('../http/connection');
  const bus = require('../events/eventbus') as typeof import('../events/eventbus');
  const modal = require('./modal') as typeof import('./modal');
  const http = jest.mocked(require('../http/http') as typeof import('../http/http'));
  const online = () => connection.setConnectionStatus(connection.ConnectionStatus.CONNECTED);
  const offline = () => connection.setConnectionStatus(connection.ConnectionStatus.DISCONNECTED);
  const read = async () => {
    online();
    const state = new bus.State();
    state.name = 'Idle';
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state, new bus.State()));
    bus.modalChannel.sendEvent(new bus.ModalEvent(modal.currentModal, modal.currentModal));
    tools.processTools(table);
    await tools.loadToolParams();
    await flush();
  };
  tools.initTools();
  connection.trackConnection();
  const sent = () => http.sendCommandAndGetStatus.mock.calls.map(c => c[0] as string);
  return {tools, http, offline, read, sent};
}

// Imported offsets ride along in the file but must never be applied ([R307]).
const imported = [
  {number: 1, name: '6mm flat', type: 'FLAT', diameterMm: 6, offsetMm: -3, measured: true},
  {number: 3, name: '--', type: 'DRILL', diameterMm: 5, holderId: 'my-shrink', offsetMm: 12.5, measured: true},
] as unknown as import('./tools').ReplaceToolSpec[];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('touchnc.tools.measured', '[1,2]');
  localStorage.setItem('touchnc.tools.referenceZ', '-50');
  jest.mocked(require('../http/http').sendCommandAndGetStatus).mockClear();
  jest.mocked(require('../http/http').writeFile).mockClear();
});

test('[E296] [R307] [R300] connected import: offsets 0, all unmeasured (reference first), holders merged, then G43.1 Z0', async () => {
  const c = start();
  await c.read();
  expect(c.tools.isMeasured(2)).toBe(true);
  c.http.sendCommandAndGetStatus.mockClear();
  c.http.writeFile.mockClear();
  const ok = await c.tools.replaceTools(imported, {holders: [holder], remeasure: true});
  expect(ok).toBe(true);
  const cmds = c.sent();
  expect(cmds).toHaveLength(16);
  expect(cmds[0]).toBe('$T1=6mm flat,0');  // never the imported -3
  expect(cmds[1]).toBe('$T2=--,0');
  expect(cmds[2]).toMatch(/^\$T3=.*5.*,0$/);  // geometry-only slot named from its geometry
  expect(cmds[2]).not.toBe('$T3=--,0');
  cmds.slice(0, 15).forEach((cmd, i) => expect(cmd).toMatch(new RegExp(`^\\$T${i + 1}=.+,0$`)));
  expect(cmds[15]).toBe('G43.1 Z0');  // after the slot writes
  expect(c.http.writeFile).toHaveBeenCalledTimes(1);
  const file = JSON.parse(c.http.writeFile.mock.calls[0][1] as string);
  expect(file.tools[3]).toMatchObject({type: 'DRILL', diameterMm: 5, holderId: 'my-shrink'});
  expect(file.tools[2]).toBeUndefined();
  const ids = file.holders.map((h: {id: string}) => h.id);
  expect(ids).toContain('my-shrink');
  expect(ids).toContain('er16');  // none deleted
  expect(c.tools.getToolHolder('my-shrink')?.name).toBe('My shrink');
  expect(localStorage.getItem('touchnc.tools.referenceZ')).toBeNull();
  expect(JSON.parse(localStorage.getItem('touchnc.tools.measured')!)).toEqual([]);
  expect(JSON.parse(localStorage.getItem('touchnc.tools.unmeasured')!)).toEqual([1, 3]);
  expect(c.tools.tools[0].offset).toBe(0);
  for (const n of [1, 2, 3]) expect(c.tools.isMeasured(n)).toBe(false);
  expect(c.tools.toolReferenceRequired()).toBe(true);
  // the controller's echo keeps the geometry attached and the lengths unmeasured
  c.tools.processTool(`[TOOL:3,${cmds[2].slice(4, -2)},0]`);
  expect(c.tools.tools[3]).toMatchObject({type: 'DRILL', diameterMm: 5});
  expect(c.tools.isMeasured(3)).toBe(false);
});

test('[E296] [R307] [R283] a PROBE slot in the import is the reference and listed first as unmeasured', async () => {
  const c = start();
  await c.read();
  await c.tools.replaceTools([{number: 2, name: 'ball'}, {number: 5, name: 'probe', type: 'PROBE', diameterMm: 2}],
      {remeasure: true});
  expect(JSON.parse(localStorage.getItem('touchnc.tools.unmeasured')!)).toEqual([5, 2]);
  expect(c.tools.referenceToolNumber()).toBe(5);
  expect(c.tools.toolReferenceRequired()).toBe(true);
});

test('[E296] [R307] [R266] offline import is a draft: no controller or LocalFS writes, lengths unmeasured, offset 0 on sync', async () => {
  const c = start();
  await c.read();
  c.offline();
  c.http.sendCommandAndGetStatus.mockClear();
  c.http.writeFile.mockClear();
  const ok = await c.tools.replaceTools(
      [{number: 2, name: '3mm ball', offsetMm: 4} as unknown as import('./tools').ReplaceToolSpec, imported[1]],
      {holders: [holder], remeasure: true});
  expect(ok).toBe(true);
  expect(c.http.sendCommandAndGetStatus).not.toHaveBeenCalled();
  expect(c.http.writeFile).not.toHaveBeenCalled();
  expect(localStorage.getItem('touchnc.tools.draft')).not.toBeNull();
  expect(c.tools.tools[1].name).toBe('--');
  expect(c.tools.isMeasured(2)).toBe(false);
  expect(c.tools.isMeasured(3)).toBe(false);
  expect(localStorage.getItem('touchnc.tools.referenceZ')).toBeNull();
  // reconnect: the draft syncs with every replaced slot at offset 0, never the imported or old offsets
  await c.read();
  const writes = c.sent().filter(cmd => /^\$T\d+=/.test(cmd));
  expect(writes).toContain('$T1=--,0');
  expect(writes).toContain('$T2=3mm ball,0');
  expect(writes.some(cmd => /^\$T3=.+,0$/.test(cmd) && cmd != '$T3=--,0')).toBe(true);
  expect(writes.every(cmd => cmd.endsWith(',0'))).toBe(true);
  const file = JSON.parse(c.http.writeFile.mock.calls.at(-1)![1] as string);
  expect(file.holders.map((h: {id: string}) => h.id)).toContain('my-shrink');
  expect(localStorage.getItem('touchnc.tools.draft')).toBeNull();
  expect(c.tools.isMeasured(2)).toBe(false);
});

describe('simulator import restores lengths ([R315])', () => {
  const specs = [
    {number: 1, name: '6mm flat'}, {number: 2, name: '3mm ball'}, {number: 3, name: 'drill'},
  ] as import('./tools').ReplaceToolSpec[];
  const slots = [
    {number: 1, offsetMm: 0, measured: true}, {number: 2, offsetMm: -2.5, measured: true},
    {number: 3, offsetMm: 12.5, measured: false},
  ];
  function startOn(simulator: boolean) {
    const c = start();
    (require('../http/firmware') as typeof import('../http/firmware')).firmware.simulator = simulator;
    const modal = (require('./modal') as typeof import('./modal')).currentModal;
    modal.tool = 2;
    return {...c, modal};
  }

  test('[E308] [R315] [R300] on the simulator: offsets written, measured flags and reference Z restored, then G43.1 of the active tool', async () => {
    const c = startOn(true);
    await c.read();
    c.http.sendCommandAndGetStatus.mockClear();
    expect(await c.tools.replaceTools(specs, {remeasure: true, lengths: {slots, referenceZ: -50}})).toBe(true);
    const cmds = c.sent();
    expect(cmds.slice(0, 4)).toEqual(['$T1=6mm flat,0', '$T2=3mm ball,-2.5', '$T3=drill,0', '$T4=--,0']);
    expect(cmds).toHaveLength(16);
    expect(cmds[15]).toBe('G43.1 Z-2.5');
    expect(c.tools.tools[0].offset).toBe(-50);
    expect(localStorage.getItem('touchnc.tools.referenceZ')).toBe('-50');
    expect(c.tools.isMeasured(1)).toBe(true);
    expect(c.tools.isMeasured(2)).toBe(true);
    expect(c.tools.isMeasured(3)).toBe(false);
    expect(c.tools.tools[3].offset).toBe(0);
    expect(JSON.parse(localStorage.getItem('touchnc.tools.unmeasured')!)).toEqual([3]);
    expect(c.tools.toolReferenceRequired()).toBe(false);
  });

  test('[E308] [R315] under G20 the offset is written in inches; the reference tool active gives G43.1 Z0', async () => {
    const c = startOn(true);
    await c.read();
    c.modal.units = 'G20';
    c.modal.tool = 1;
    try {
      c.http.sendCommandAndGetStatus.mockClear();
      await c.tools.replaceTools(specs, {remeasure: true, lengths: {slots, referenceZ: -50}});
      expect(c.sent()[1]).toBe('$T2=3mm ball,-0.09843');
      expect(c.sent()[15]).toBe('G43.1 Z0');
    } finally {
      c.modal.units = 'G21';
    }
  });

  test('[E308] [R315] without referenceZ (older export) the reference stays unmeasured, other measured slots stay measured', async () => {
    const c = startOn(true);
    await c.read();
    await c.tools.replaceTools(specs, {remeasure: true, lengths: {slots}});
    expect(c.tools.isMeasured(1)).toBe(false);
    expect(c.tools.isMeasured(2)).toBe(true);
    expect(localStorage.getItem('touchnc.tools.referenceZ')).toBeNull();
    expect(JSON.parse(localStorage.getItem('touchnc.tools.unmeasured')!)).toEqual([1, 3]);
    expect(c.tools.toolReferenceRequired()).toBe(true);
  });

  test('[E309] [R315] [R307] [C4] lengths are ignored on a real controller even if passed: offsets 0, all unmeasured, G43.1 Z0', async () => {
    const c = startOn(false);
    await c.read();
    c.http.sendCommandAndGetStatus.mockClear();
    await c.tools.replaceTools(specs, {remeasure: true, lengths: {slots, referenceZ: -50}});
    const cmds = c.sent();
    cmds.slice(0, 15).forEach(cmd => expect(cmd).toMatch(/,0$/));
    expect(cmds[15]).toBe('G43.1 Z0');
    for (const n of [1, 2, 3]) expect(c.tools.isMeasured(n)).toBe(false);
    expect(localStorage.getItem('touchnc.tools.referenceZ')).toBeNull();
  });

  test('[E309] [R315] [R266] offline the lengths are ignored even with a stale simulator flag', async () => {
    const c = startOn(true);
    await c.read();
    c.offline();
    c.http.sendCommandAndGetStatus.mockClear();
    await c.tools.replaceTools(specs, {remeasure: true, lengths: {slots, referenceZ: -50}});
    expect(c.http.sendCommandAndGetStatus).not.toHaveBeenCalled();
    for (const n of [1, 2, 3]) expect(c.tools.isMeasured(n)).toBe(false);
    expect(localStorage.getItem('touchnc.tools.referenceZ')).toBeNull();
  });
});
