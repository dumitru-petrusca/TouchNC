export {};

jest.mock('../http/http', () => ({
  GET_TOOL_TABLE_CMD: '$TT', GET_PARSER_STATE_CMD: '$G',
  serverUrl: jest.fn(() => 'http://mill-a'),
  sendCommandAndGetStatus: jest.fn(async () => {}),
  sendHttpRequest: jest.fn(async () => '{"version":1,"tools":{}}'),
  writeFile: jest.fn(async () => ({ok: true})),
}));
jest.mock('../messages/messages', () => ({messages: {warning: jest.fn(), info: jest.fn()}}));
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const draftKey = 'touchnc.tools.draft';
const cacheKey = 'touchnc.tools.cache';
const table = (name = '3mm ball', offset = -2.5) => '[TOOLS:' + ['1,6mm flat,0', `2,${name},${offset}`,
  ...Array.from({length: 13}, (_, i) => `${i + 3},--,0`)].join(';') + ']';

function start() {
  jest.resetModules();
  const tools = require('./tools') as typeof import('./tools');
  const connection = require('../http/connection') as typeof import('../http/connection');
  const bus = require('../events/eventbus') as typeof import('../events/eventbus');
  const modal = require('./modal') as typeof import('./modal');
  const http = jest.mocked(require('../http/http') as typeof import('../http/http'));
  const warning = require('../messages/messages').messages.warning as jest.Mock;
  const online = () => connection.setConnectionStatus(connection.ConnectionStatus.CONNECTED);
  const offline = () => connection.setConnectionStatus(connection.ConnectionStatus.DISCONNECTED);
  const status = (name: string) => {
    const state = new bus.State();
    state.name = name;
    bus.statusReportChannel.sendEvent(new bus.StatusReportEvent(state, new bus.State()));
  };
  const modes = () => bus.modalChannel.sendEvent(new bus.ModalEvent(modal.currentModal, modal.currentModal));
  const read = async (rows = table(), state = 'Idle') => {
    online();
    status(state);
    modes();
    tools.processTools(rows);
    await tools.loadToolParams();
    await flush();
  };
  tools.initTools();
  connection.trackConnection();
  return {tools, http, warning, online, offline, status, modes, modal, read};
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('touchnc.tools.measured', '[1,2]');
  localStorage.setItem('touchnc.tools.referenceZ', '-50');
});

test('[E221] [R266] offline geometry survives reload without a command; wait for fresh Idle, table and units', async () => {
  const a = start();
  await a.read();
  const cache = localStorage.getItem(cacheKey);
  a.offline();
  a.tools.requestTools();
  a.tools.loadTool(3);
  a.tools.setCurrentToolOffset(-44);
  await a.tools.setToolParams(3, {type: 'FLAT', diameterMm: 6, holderId: 'er32'});
  expect(a.http.sendCommandAndGetStatus).not.toHaveBeenCalled();
  expect(a.http.writeFile).not.toHaveBeenCalled();
  expect(localStorage.getItem(cacheKey)).toBe(cache);
  expect(localStorage.getItem('touchnc.tools.referenceZ')).toBe('-50');
  const b = start();
  expect(b.tools.effectiveToolParams(3)).toMatchObject({type: 'FLAT', diameterMm: 6, holderId: 'er32'});
  b.online();
  b.tools.processTools(table());
  await b.tools.loadToolParams();
  expect(b.tools.toolsReady()).toBe(false);
  b.status('Idle');
  expect(b.http.writeFile).not.toHaveBeenCalled();
  b.modes();
  await flush();
  expect(b.http.sendCommandAndGetStatus.mock.calls.map(c => c[0])).toEqual(['$T3=6mm flat,0']);
  expect(JSON.parse(b.http.writeFile.mock.calls[0][1]).tools[3].holderId).toBe('er32');
  expect(b.warning).not.toHaveBeenCalled();
  expect(localStorage.getItem(draftKey)).toBeNull();
});

test('[E222] [I5] [R266] changed T1 invalidates dependents despite nonzero offsets and reload until new measurements succeed', async () => {
  const a = start();
  await a.read();
  a.offline();
  await a.tools.setToolParams(1, {holderId: 'er32'});
  expect(a.tools.unmeasuredProgramTools([1, 2])).toEqual([1, 2]);
  await a.read();
  expect(a.warning).toHaveBeenCalledTimes(1);
  expect(a.warning).toHaveBeenCalledWith('Tool lengths may have changed. Remeasure: T1, T2.');
  expect(a.tools.toolReferenceRequired()).toBe(true);
  const b = start();
  await b.read();
  expect(b.tools.unmeasuredProgramTools([1, 2])).toEqual([1, 2]);
  b.modal.currentModal.tool = 2;
  b.tools.setCurrentToolOffset(-31);
  expect(b.http.sendCommandAndGetStatus).not.toHaveBeenCalled();
  b.modal.currentModal.tool = 1;
  b.http.sendCommandAndGetStatus.mockRejectedValueOnce('Write failed');
  b.tools.setCurrentToolOffset(-36);
  await flush();
  expect(localStorage.getItem('touchnc.tools.referenceZ')).toBe('-50');
  expect(b.tools.toolReferenceRequired()).toBe(true);
  b.tools.setCurrentToolOffset(-30);
  await flush();
  expect(b.tools.unmeasuredProgramTools([1, 2])).toEqual([2]);
  b.modal.currentModal.tool = 2;
  b.http.sendCommandAndGetStatus.mockRejectedValueOnce('Write failed');
  b.tools.setCurrentToolOffset(-31);
  await flush();
  expect(b.tools.isMeasured(2)).toBe(false);
  b.tools.setCurrentToolOffset(-31);
  await flush();
  expect(b.tools.unmeasuredProgramTools([1, 2])).toEqual([]);
});

test('[E221] [R266] material alone preserves a legacy measured cutter; stickout invalidates only its own length', async () => {
  const c = start();
  await c.read();
  c.offline();
  await c.tools.setToolParams(2, {material: 'HSS'});
  await c.read();
  expect(c.tools.isMeasured(2)).toBe(true);
  expect(c.tools.tools[2].name).toBe('3mm ball');
  expect(c.warning).not.toHaveBeenCalled();
  c.http.sendHttpRequest.mockResolvedValue(c.http.writeFile.mock.calls[0][1]);
  c.offline();
  await c.tools.setToolParams(2, {stickoutMm: 25});
  await c.read();
  expect(c.tools.isMeasured(1)).toBe(true);
  expect(c.tools.isMeasured(2)).toBe(false);
  expect(c.warning).toHaveBeenCalledWith('Tool lengths may have changed. Remeasure: T2.');
});

test('[R266] conflicts never overwrite a live change; independent edits sync and do not repeat', async () => {
  const c = start();
  await c.read();
  c.offline();
  c.tools.clearTool(2);
  await c.tools.setToolParams(3, {type: 'DRILL', diameterMm: 4});
  await c.read(table('live', 12));
  expect(c.http.sendCommandAndGetStatus.mock.calls.map(([cmd]) => cmd)).toEqual(['$T3=4mm drill,0']);
  expect(c.tools.tools[2].name).toBe('live');
  expect(c.warning).toHaveBeenCalledWith(expect.stringContaining('T2 changed on FluidNC'));
  expect(JSON.parse(localStorage.getItem(draftKey)!).replaced).toEqual([2]);
});

test('[R266] no writes to another controller or without a verified baseline', async () => {
  const c = start();
  await c.read();
  c.offline();
  await c.tools.setToolParams(3, {type: 'DRILL'});
  c.http.serverUrl.mockReturnValue('http://mill-b');
  await c.read();
  expect(c.http.sendCommandAndGetStatus).not.toHaveBeenCalled();
  expect(c.http.writeFile).not.toHaveBeenCalled();
  expect(localStorage.getItem(draftKey)).not.toBeNull();
  localStorage.clear();
  const fresh = start();
  await fresh.tools.setToolParams(3, {type: 'BALL'});
  await fresh.read();
  expect(fresh.http.writeFile).not.toHaveBeenCalled();
  expect(localStorage.getItem(draftKey)).not.toBeNull();
});

test('[R266] read failure or busy controller defers sync; failed upload retains the draft', async () => {
  const c = start();
  await c.read();
  c.offline();
  await c.tools.setToolParams(2, {holderId: 'er32'});
  c.http.sendHttpRequest.mockRejectedValueOnce(new Error('503'));
  await c.read();
  expect(c.http.writeFile).not.toHaveBeenCalled();
  c.offline();
  await c.read(table(), 'Run');
  expect(c.http.writeFile).not.toHaveBeenCalled();
  c.http.writeFile.mockRejectedValueOnce(new Error('upload failed'));
  c.status('Idle');
  await flush();
  expect(c.http.writeFile).not.toHaveBeenCalled();
  c.tools.processTools(table());
  await flush();
  expect(c.http.writeFile).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(draftKey)).not.toBeNull();
});

test('[R266] disconnect during a write prevents subsequent slot and file writes', async () => {
  const c = start();
  await c.read();
  c.offline();
  c.tools.replaceTools([{number: 1, name: 'first'}, {number: 2, name: 'second'}]);
  c.http.sendCommandAndGetStatus.mockImplementationOnce(async () => c.offline());
  await c.read();
  expect(c.http.sendCommandAndGetStatus).toHaveBeenCalledTimes(1);
  expect(c.http.writeFile).not.toHaveBeenCalled();
  expect(localStorage.getItem(draftKey)).not.toBeNull();
});

test('[E221] [R266] a custom holder edit survives offline reload and invalidates only the mounted tool', async () => {
  const holder = {id: 'fixture', name: 'Fixed bore', segments: [{heightMm: 20, bottomDiameterMm: 22, topDiameterMm: 24}]};
  const file = JSON.stringify({version: 1, tools: {2: {name: '3mm ball', holderId: 'fixture'}}, holders: [holder]});
  const a = start();
  a.http.sendHttpRequest.mockResolvedValue(file);
  await a.read();
  a.offline();
  holder.segments[0].heightMm = 24;
  await a.tools.saveToolHolder(holder);
  expect(a.tools.isMeasured(2)).toBe(false);
  expect(a.http.writeFile).not.toHaveBeenCalled();
  const b = start();
  b.http.sendHttpRequest.mockResolvedValue(file);
  expect(b.tools.getToolHolder(holder.id)?.segments[0].heightMm).toBe(24);
  await b.read();
  expect(b.tools.isMeasured(2)).toBe(false);
  expect(b.tools.isMeasured(1)).toBe(true);
  expect(b.http.writeFile).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(draftKey)).toBeNull();
});

test('[E222] [R266] clearing a measured but unnamed reference still invalidates its dependents', async () => {
  const a = start();
  const rows = table().replace('6mm flat', '--');
  await a.read(rows);
  a.offline();
  a.tools.clearTool(1);
  expect(a.tools.isMeasured(1)).toBe(false);
  await a.read(rows);
  expect(a.tools.unmeasuredProgramTools([1, 2])).toEqual([1, 2]);
  expect(a.tools.toolReferenceRequired()).toBe(true);
});

test('[R58] [C2] [R266] real FluidNC double-bracketed [TOOLS:...]] and [TOOL:...]] mark tools ready and parse commas in legacy names', async () => {
  const a = start();
  const realTable = '[TOOLS:' + ['1,1/4, flat,0.000', '2,3mm ball,-2.500',
    ...Array.from({length: 13}, (_, i) => `${i + 3},--,0.000`)].join(';') + ']]';
  await a.read(realTable);
  expect(a.tools.toolsReady()).toBe(true);
  expect(a.tools.tools[1].name).toBe('1/4, flat');
  expect(a.tools.tools[2].offset).toBe(-2.5);
  expect(a.tools.tools[15].name).toBe('--');
  expect(a.tools.tools[15].offset).toBe(0);

  a.tools.processTool('[TOOL:4,6mm [fin],-4.125]]');
  expect(a.tools.tools[4].name).toBe('6mm [fin]');
  expect(a.tools.tools[4].offset).toBe(-4.125);
});

test('[R58] [R266] re-selecting Tools retries $G when initial modal state has not arrived', async () => {
  const a = start();
  a.online();
  a.status('Idle');
  a.tools.requestTools();  // initial onConnected() call: does not duplicate $G
  await flush();
  expect(a.http.sendCommandAndGetStatus.mock.calls.map(c => c[0])).toEqual(['$TT']);
  a.http.sendCommandAndGetStatus.mockClear();

  a.tools.requestTools();  // user selects Tools while freshModal is still false
  await flush();
  expect(a.http.sendCommandAndGetStatus.mock.calls.map(c => c[0])).toEqual(['$G', '$TT']);
});
