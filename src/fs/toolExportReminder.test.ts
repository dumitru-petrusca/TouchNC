export {};

jest.mock('../http/http', () => ({
  GET_TOOL_TABLE_CMD: '$TT', GET_PARSER_STATE_CMD: '$G',
  serverUrl: jest.fn(() => 'http://mill-a'),
  sendCommandAndGetStatus: jest.fn(async () => {}),
  sendHttpRequest: jest.fn(async () => '{"version":1,"tools":{}}'),
  writeFile: jest.fn(async () => ({ok: true})),
}));
jest.mock('../messages/messages', () => ({messages: {warning: jest.fn(), info: jest.fn(), error: jest.fn()}}));
import {TextDecoder, TextEncoder} from 'util';

Object.assign(globalThis, {TextDecoder, TextEncoder});  // jsdom lacks them
const flush = () => new Promise(resolve => setTimeout(resolve, 0));
const table = '[TOOLS:' + ['1,6mm flat,0', '2,3mm ball,-2.5', ...Array.from({length: 13}, (_, i) => `${i + 3},--,0`)]
    .join(';') + ']';

function start() {
  jest.resetModules();
  const tools = require('../machine/tools') as typeof import('../machine/tools');
  const dropboxTools = require('./toolDropbox') as typeof import('./toolDropbox');
  const connection = require('../http/connection') as typeof import('../http/connection');
  const bus = require('../events/eventbus') as typeof import('../events/eventbus');
  const modal = require('../machine/modal') as typeof import('../machine/modal');
  const http = jest.mocked(require('../http/http') as typeof import('../http/http'));
  const read = async () => {
    connection.setConnectionStatus(connection.ConnectionStatus.CONNECTED);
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
  return {tools, dropboxTools, modal: modal.currentModal, http, read};
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('touchnc.tools.measured', '[1,2]');
  localStorage.setItem('touchnc.tools.referenceZ', '-50');
});

test('[E310] [R316] never exported: pending while any slot is defined; an export clears it', async () => {
  const c = start();
  await c.read();
  expect(c.dropboxTools.toolTableExportPending()).toBe(true);
  const overwriteFile = jest.fn().mockResolvedValue({});
  await c.dropboxTools.exportToolsToDropbox({overwriteFile} as any);
  expect(c.dropboxTools.toolTableExportPending()).toBe(false);
  expect(Object.keys(JSON.parse(localStorage.getItem('touchnc.tools.exportedHash')!))).toEqual(['http://mill-a']);
});

test('[E310] [R316] a measurement or a geometry edit makes the export pending; recording an import clears it', async () => {
  const c = start();
  await c.read();
  c.dropboxTools.markToolTableExported();
  expect(c.dropboxTools.toolTableExportPending()).toBe(false);
  c.modal.tool = 2;
  expect(await c.tools.setCurrentToolOffset(-60)).toBe(true);  // T2 measured at -10
  expect(c.tools.tools[2].offset).toBe(-10);
  expect(c.dropboxTools.toolTableExportPending()).toBe(true);
  c.dropboxTools.markToolTableExported();
  expect(c.dropboxTools.toolTableExportPending()).toBe(false);
  await c.tools.setToolParams(2, {diameterMm: 4});
  expect(c.dropboxTools.toolTableExportPending()).toBe(true);
  await c.tools.replaceTools([{number: 1, name: 'x'}], {remeasure: true});
  c.dropboxTools.markToolTableExported();  // what a successful import does ([R307])
  expect(c.dropboxTools.toolTableExportPending()).toBe(false);
});

test('[E398] [R316] adding, editing or deleting a library holder makes the export pending', async () => {
  const c = start();
  await c.read();
  const seen = jest.fn();
  require('../events/eventbus').toolTableChannel.register(seen, 'reminder-test');
  c.dropboxTools.markToolTableExported();
  expect(c.dropboxTools.toolTableExportPending()).toBe(false);
  const shrink = {id: 'my-shrink', name: 'My shrink', segments: [{heightMm: 30, bottomDiameterMm: 20, topDiameterMm: 24}]};
  expect((await c.tools.saveToolHolder(shrink)).ok).toBe(true);
  expect(seen).toHaveBeenCalled();  // [U95] re-evaluates its badge on tool table events
  expect(c.dropboxTools.toolTableExportPending()).toBe(true);
  c.dropboxTools.markToolTableExported();
  expect((await c.tools.saveToolHolder({...shrink, name: 'My shrink 2'})).ok).toBe(true);
  expect(c.dropboxTools.toolTableExportPending()).toBe(true);
  c.dropboxTools.markToolTableExported();
  expect(await c.tools.deleteToolHolder('my-shrink')).toBe(true);
  expect(c.dropboxTools.toolTableExportPending()).toBe(true);
});

test('[E310] [R316] each controller address keeps its own record', async () => {
  const c = start();
  await c.read();
  c.dropboxTools.markToolTableExported();
  expect(c.dropboxTools.toolTableExportPending()).toBe(false);
  c.http.serverUrl.mockReturnValue('http://mill-b');
  expect(c.dropboxTools.toolTableExportPending()).toBe(true);
  c.http.serverUrl.mockReturnValue('http://mill-a');
  expect(c.dropboxTools.toolTableExportPending()).toBe(false);
});
