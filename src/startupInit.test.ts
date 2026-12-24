export {};

// The modules main.ts initialises at startup register their event listeners only when their init
// function is called, not when they are imported, so the registration order is the one in main.ts.
// Each test loads fresh copies of the modules (and of the event bus).

(globalThis as any).structuredClone ??= (v: any) => JSON.parse(JSON.stringify(v));

// the 3D preview pulls in three.js (ES modules); program.ts only needs the object
jest.mock('./toolpath/display', () => ({display: {}}));

type Bus = typeof import('./events/eventbus');

function spyOnChannels(bus: Bus) {
  return ['startupChannel', 'tabSelectChannel', 'modalChannel', 'statusReportChannel', 'machineSettingsChannel',
    'resetChannel', 'messageChannel', 'restartChannel', 'primaryActionChannel', 'connectionChannel']
    .map(name => jest.spyOn((bus as any)[name], 'register'));
}

let bus: Bus;
let spies: jest.SpyInstance[];

beforeEach(() => {
  jest.resetModules();
  bus = require('./events/eventbus');
  spies = spyOnChannels(bus);
});

afterEach(() => {
  jest.restoreAllMocks();
});

const registered = () => spies.reduce((n, s) => n + s.mock.calls.length, 0);

test('importing the modules registers no listeners', () => {
  require('./messages/messages');
  require('./machine/modal');
  require('./machine/machine');
  require('./machine/tools');
  require('./ui/program');
  require('./machine/probe');
  require('./machine/workZeroProbe');
  require('./http/socket');
  expect(registered()).toBe(0);
});

test('initMessages: the welcome message on startup', () => {
  const {initMessages, messages} = require('./messages/messages');
  initMessages();
  bus.startupChannel.sendEvent();
  expect(messages.messagesText).toContain('Welcome to TouchNC!');
});

test('[R266] [R299] initTools, initProgram, initProbe, initWorkZeroProbe, initSocket each register their listeners', () => {
  const counts: Record<string, number> = {};
  const count = (name: string, init: () => void) => {
    const before = registered();
    init();
    counts[name] = registered() - before;
  };
  count('tools', require('./machine/tools').initTools);
  count('program', require('./ui/program').initProgram);
  count('probe', require('./machine/probe').initProbe);
  count('workZeroProbe', require('./machine/workZeroProbe').initWorkZeroProbe);
  count('socket', require('./http/socket').initSocket);
  expect(counts).toEqual({tools: 3, program: 3, probe: 1, workZeroProbe: 3, socket: 1});
});

test('initProbe: a controller reset cancels probing', () => {
  const {initProbe, probe} = require('./machine/probe');
  const cancel = jest.spyOn(probe, 'cancel').mockImplementation(() => {});
  bus.resetChannel.sendEvent();
  expect(cancel).not.toHaveBeenCalled();
  initProbe();
  bus.resetChannel.sendEvent();
  expect(cancel).toHaveBeenCalledTimes(1);
});
