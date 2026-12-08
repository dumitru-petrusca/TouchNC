export {};

// Tests for the WebSocket bootstrap, connection watchdog and incoming message routing.
// socket.ts keeps module-level state and assigns window.onload at import time, so every
// test loads a fresh copy of the module (and fresh copies of the mocked collaborators).

jest.mock('../main', () => ({initUI: jest.fn()}));
jest.mock('../machine/machine', () => ({
  markCriticalAlarm: jest.fn(),
  onControllerReset: jest.fn(),
  processMachineState: jest.fn(),
  processSettingRead: jest.fn(),
  setMachineProperties: jest.fn(),
}));
jest.mock('../machine/tools', () => ({processTool: jest.fn(), processTools: jest.fn()}));
jest.mock('../dialog/connectdlg', () => ({
  ConnectDialog: jest.fn(),
  disableUI: jest.fn(),
  enableUI: jest.fn(),
  firmware: {async: false, port: 81},
}));
jest.mock('./http', () => ({
  CancelCurrentUpload: jest.fn(),
  dropPendingCommands: jest.fn(),
  getPageId: jest.fn(() => ''),
  processCommandCompletion: jest.fn(),
  processCommandError: jest.fn(),
  serverUrl: jest.fn(() => 'http://fluidnc.local'),
  setPageId: jest.fn(),
  setServerUrl: jest.fn(),
}));
jest.mock('../machine/probe', () => ({
  probe: {processProbeResult: jest.fn(), isCurrentlyProbing: jest.fn(() => false), cancel: jest.fn()},
}));
jest.mock('../ui/commonStyles', () => ({registerClasses: jest.fn()}));
jest.mock('../machine/modal', () => ({processModal: jest.fn()}));
jest.mock('../messages/messages', () => ({
  messages: {error: jest.fn(), info: jest.fn(), message: jest.fn()},
}));
jest.mock('../ui/theme', () => ({applyTheme: jest.fn(), savedTheme: jest.fn(() => 'saved-theme')}));
jest.mock('../events/eventbus', () => ({
  startupChannel: {sendEvent: jest.fn()},
  restartChannel: {register: jest.fn()},
}));
jest.mock('../config/preferences', () => ({
  ConnectionMonitoring: {None: 0, Report: 1},
  preferences: {
    load: jest.fn(() => Promise.resolve()),
    theme: jest.fn(() => 'pref-theme'),
    connectionMonitoring: jest.fn(() => 0),
    recoveryPeriod: jest.fn(() => 1000),
  },
}));
jest.mock('./reporting', () => ({reporting: {start: jest.fn()}}));
jest.mock('../dialog/inputdlg', () => ({InputDialog: jest.fn()}));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static throwOnConstruct = false;
  binaryType = 'blob';
  onopen: ((e: any) => void) | null = null;
  onclose: ((e: any) => void) | null = null;
  onerror: ((e: any) => void) | null = null;
  onmessage: ((e: any) => void) | null = null;
  close = jest.fn();

  constructor(public url: string, public protocols?: string[]) {
    if (FakeWebSocket.throwOnConstruct) {
      throw new Error('cannot connect');
    }
    FakeWebSocket.instances.push(this);
  }

  open() {
    this.onopen!({target: this});
  }

  receiveText(data: string) {
    this.onmessage!({target: this, data});
  }

  receiveBinary(text: string) {
    const buf = new ArrayBuffer(text.length);
    const view = new Uint8Array(buf);
    for (let i = 0; i < text.length; i++) {
      view[i] = text.charCodeAt(i);
    }
    this.onmessage!({target: this, data: buf});
  }
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners: Record<string, (e: any) => void> = {};
  close = jest.fn();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(name: string, listener: (e: any) => void) {
    this.listeners[name] = listener;
  }
}

type Mod = typeof import('./socket');

interface Ctx {
  socket: Mod;
  main: jest.Mocked<typeof import('../main')>;
  machine: any;
  tools: any;
  connectdlg: any;
  http: any;
  probe: any;
  styles: any;
  modal: any;
  messages: any;
  theme: any;
  eventbus: any;
  preferences: any;
  reporting: any;
  inputdlg: any;
}

function load(): Ctx {
  jest.resetModules();
  const socket = require('./socket') as Mod;
  return {
    socket,
    main: require('../main'),
    machine: require('../machine/machine'),
    tools: require('../machine/tools'),
    connectdlg: require('../dialog/connectdlg'),
    http: require('./http'),
    probe: require('../machine/probe').probe,
    styles: require('../ui/commonStyles'),
    modal: require('../machine/modal'),
    messages: require('../messages/messages').messages,
    theme: require('../ui/theme'),
    eventbus: require('../events/eventbus'),
    preferences: require('../config/preferences').preferences,
    reporting: require('./reporting').reporting,
    inputdlg: require('../dialog/inputdlg'),
  };
}

const flushPromises = async () => {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
};

let logSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers({now: 1_000_000});
  FakeWebSocket.instances = [];
  FakeWebSocket.throwOnConstruct = false;
  FakeEventSource.instances = [];
  (globalThis as any).WebSocket = FakeWebSocket;
  delete (window as any).EventSource;
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

/** Loads the module, starts the watchdog and lets it create the first socket. */
function startConnected(opts: {open?: boolean} = {}): Ctx & {ws: FakeWebSocket} {
  const ctx = load();
  ctx.socket.setupSocketWatchdog();
  jest.advanceTimersByTime(100);
  expect(FakeWebSocket.instances).toHaveLength(1);
  const ws = FakeWebSocket.instances[0];
  if (opts.open !== false) {
    ws.open();
  }
  return {...ctx, ws};
}

describe('window.onload bootstrap', () => {
  test('asks for the server URL when none is configured, then connects', () => {
    const ctx = load();
    ctx.http.serverUrl.mockReturnValue('');

    (window.onload as any)();

    expect(ctx.styles.registerClasses).toHaveBeenCalled();
    expect(ctx.theme.applyTheme).toHaveBeenCalledWith('saved-theme');
    expect(ctx.inputdlg.InputDialog).toHaveBeenCalledTimes(1);
    const [prompt, , placeholder, onValue] = ctx.inputdlg.InputDialog.mock.calls[0];
    expect(prompt).toBe('Please enter the server URL');
    expect(placeholder).toBe('http://fluidnc.local');
    expect(ctx.connectdlg.ConnectDialog).not.toHaveBeenCalled();

    onValue('http://192.168.1.10');
    expect(ctx.http.setServerUrl).toHaveBeenCalledWith('http://192.168.1.10');
    expect(ctx.connectdlg.ConnectDialog).toHaveBeenCalledTimes(1);
  });

  test('connects straight away when a server URL is configured', () => {
    const ctx = load();

    (window.onload as any)();

    expect(ctx.inputdlg.InputDialog).not.toHaveBeenCalled();
    expect(ctx.connectdlg.ConnectDialog).toHaveBeenCalledTimes(1);
  });

  test('after the firmware handshake, loads preferences, applies the theme and starts the socket', async () => {
    const ctx = load();
    (window.onload as any)();
    const onConnect = ctx.connectdlg.ConnectDialog.mock.calls[0][0];
    const fw = {target: 'esp32', machine: 'MILL'};

    onConnect(fw);
    expect(ctx.machine.setMachineProperties).toHaveBeenCalledWith(fw);
    expect(ctx.preferences.load).toHaveBeenCalled();
    await flushPromises();
    expect(ctx.theme.applyTheme).toHaveBeenLastCalledWith('pref-theme');

    expect(FakeWebSocket.instances).toHaveLength(0);
    jest.advanceTimersByTime(100);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe('ws://fluidnc.local:81');
    expect(ws.protocols).toEqual(['arduino']);
    expect(ws.binaryType).toBe('arraybuffer');
  });

  test('registers disconnect on the restart channel', () => {
    const ctx = load();
    expect(ctx.eventbus.restartChannel.register).toHaveBeenCalledWith(ctx.socket.disconnect);
  });
});

describe('connection watchdog', () => {
  test('on open initialises the UI, starts reporting and announces startup', () => {
    const {ws, main, reporting, connectdlg, eventbus} = startConnected({open: false});
    expect(main.initUI).not.toHaveBeenCalled();

    ws.open();

    expect(main.initUI).toHaveBeenCalledTimes(1);
    expect(reporting.start).toHaveBeenCalledTimes(1);
    expect(connectdlg.enableUI).toHaveBeenCalledTimes(1);
    expect(eventbus.startupChannel.sendEvent).toHaveBeenCalledTimes(1);

    // Connected and not monitoring: the watchdog leaves the socket alone.
    jest.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ws.close).not.toHaveBeenCalled();
  });

  test('gives up on a connection attempt after 5s and retries 2s later', () => {
    const {ws} = startConnected({open: false});

    jest.advanceTimersByTime(4900);
    expect(ws.close).not.toHaveBeenCalled();
    jest.advanceTimersByTime(200);
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(1);

    jest.advanceTimersByTime(1900);
    expect(FakeWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(200);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('a close while connected disconnects (cancels probing, disables UI) and reconnects after 2s', () => {
    const {ws, probe, connectdlg} = startConnected();

    ws.onclose!({target: ws});

    expect(probe.cancel).toHaveBeenCalledTimes(1);
    expect(connectdlg.disableUI).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalledTimes(1);
    // queued commands will get no reply on this connection (bug 15)
    expect(require('./http').dropPendingCommands).toHaveBeenCalledWith('Disconnected');

    jest.advanceTimersByTime(1900);
    expect(FakeWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(200);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('a close while still connecting just schedules a retry without touching the UI', () => {
    const {ws, connectdlg, probe} = startConnected({open: false});

    ws.onclose!({target: ws});

    expect(connectdlg.disableUI).not.toHaveBeenCalled();
    expect(probe.cancel).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1900);
    expect(FakeWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(200);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('ignores close events from stale sockets', () => {
    const {ws, connectdlg} = startConnected();

    ws.onclose!({target: {}});

    expect(connectdlg.disableUI).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('an error while connected disconnects', () => {
    const {ws, connectdlg} = startConnected();

    ws.onerror!({target: ws});

    expect(connectdlg.disableUI).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalled();
    jest.advanceTimersByTime(2100);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('an error while connecting schedules a retry', () => {
    const {ws, connectdlg} = startConnected({open: false});

    ws.onerror!({target: ws});

    expect(connectdlg.disableUI).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2100);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('ignores errors from stale sockets', () => {
    const {ws, connectdlg} = startConnected();

    ws.onerror!({target: {}});

    expect(connectdlg.disableUI).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('with report monitoring, disconnects when status reports stop for longer than the recovery period', () => {
    const {ws, preferences, connectdlg} = startConnected({open: false});
    preferences.connectionMonitoring.mockReturnValue(1);
    preferences.recoveryPeriod.mockReturnValue(1000);
    ws.open();

    // Reports keep arriving: stay connected.
    for (let i = 0; i < 10; i++) {
      jest.advanceTimersByTime(500);
      ws.receiveBinary('<Idle|MPos:0,0,0>\n');
    }
    expect(connectdlg.disableUI).not.toHaveBeenCalled();

    // Reports stop: disconnect after the recovery period.
    jest.advanceTimersByTime(1000);
    expect(connectdlg.disableUI).not.toHaveBeenCalled();
    jest.advanceTimersByTime(200);
    expect(connectdlg.disableUI).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalled();
  });

  test('a failing WebSocket constructor is logged and retried after 2s', () => {
    const ctx = load();
    FakeWebSocket.throwOnConstruct = true;
    ctx.socket.setupSocketWatchdog();

    jest.advanceTimersByTime(100);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1900);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(200);
    expect(errorSpy).toHaveBeenCalledTimes(2);
    FakeWebSocket.throwOnConstruct = false;
    jest.advanceTimersByTime(1900);
    expect(FakeWebSocket.instances).toHaveLength(0);
    jest.advanceTimersByTime(200);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('disconnect() works before any socket exists', () => {
    const ctx = load();
    expect(() => ctx.socket.disconnect()).not.toThrow();
    expect(ctx.probe.cancel).toHaveBeenCalled();
    expect(ctx.connectdlg.disableUI).toHaveBeenCalled();
  });

  test('the restart channel listener closes the live socket', () => {
    const {ws, eventbus, connectdlg} = startConnected();
    const listener = eventbus.restartChannel.register.mock.calls[0][0];

    listener();

    expect(ws.close).toHaveBeenCalled();
    expect(connectdlg.disableUI).toHaveBeenCalled();
    jest.advanceTimersByTime(2100);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

describe('async firmware (ESP3D style)', () => {
  test('connects to /ws on the page host and subscribes to server events', () => {
    const ctx = load();
    ctx.connectdlg.firmware.async = true;
    (window as any).EventSource = FakeEventSource;
    ctx.socket.setupSocketWatchdog();
    jest.advanceTimersByTime(100);

    expect(FakeWebSocket.instances[0].url).toBe('ws://' + document.location.host + '/ws');
    expect(FakeEventSource.instances).toHaveLength(1);
    const es = FakeEventSource.instances[0];
    expect(es.url).toBe('/events');
    expect(Object.keys(es.listeners).sort()).toEqual(['ActiveID', 'DHT', 'InitID']);

    es.listeners.InitID({data: '42'});
    expect(ctx.http.setPageId).toHaveBeenCalledWith('42');

    ctx.http.getPageId.mockReturnValue('42');
    es.listeners.ActiveID({data: '42'});
    expect(es.close).not.toHaveBeenCalled();
    es.listeners.ActiveID({data: '43'});
    expect(es.close).toHaveBeenCalledTimes(1);

    es.listeners.DHT({data: 'bad'});
    expect(logSpy).toHaveBeenCalledWith('DHT data invalid: bad');
  });

  test('works without EventSource support', () => {
    const ctx = load();
    ctx.connectdlg.firmware.async = true;
    ctx.socket.setupSocketWatchdog();
    jest.advanceTimersByTime(100);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeEventSource.instances).toHaveLength(0);
  });
});

describe('controller (binary) message routing', () => {
  test('status reports go to processMachineState and are not shown in the message log', () => {
    const {ws, machine, messages} = startConnected();
    ws.receiveBinary('<Idle|MPos:0.000,0.000,0.000|FS:0,0>\r\n');
    expect(machine.processMachineState).toHaveBeenCalledWith('<Idle|MPos:0.000,0.000,0.000|FS:0,0>');
    expect(messages.message).toHaveBeenCalledWith('');
  });

  test('splits a frame into trimmed, non-empty lines and dispatches each', () => {
    const {ws, machine, modal, messages} = startConnected();
    ws.receiveBinary('  <Run|MPos:1,2,3>  \r\n\r\n[GC:G0 G54 G17]\nok\n');
    expect(machine.processMachineState).toHaveBeenCalledWith('<Run|MPos:1,2,3>');
    expect(modal.processModal).toHaveBeenCalledWith('[GC:G0 G54 G17]');
    expect(messages.message.mock.calls).toEqual([[''], ['[GC:G0 G54 G17]'], ['ok']]);
  });

  test('tool table lines go to processTools / processTool and are hidden', () => {
    const {ws, tools, messages} = startConnected();
    ws.receiveBinary('[TOOLS:1,2]\n[TOOL:1|D:6]\n');
    expect(tools.processTools).toHaveBeenCalledWith('[TOOLS:1,2]');
    expect(tools.processTool).toHaveBeenCalledWith('[TOOL:1|D:6]');
    expect(messages.message.mock.calls).toEqual([[''], ['']]);
  });

  test('ok completes the pending command', () => {
    const {ws, http} = startConnected();
    ws.receiveBinary('ok\n');
    expect(http.processCommandCompletion).toHaveBeenCalledWith(true);
  });

  test('probe results go to the probe', () => {
    const {ws, probe, messages} = startConnected();
    ws.receiveBinary('[PRB:0,0,-10:1]\n');
    expect(probe.processProbeResult).toHaveBeenCalledWith('[PRB:0,0,-10:1]');
    expect(messages.message).toHaveBeenCalledWith('[PRB:0,0,-10:1]');
  });

  test('$ setting reads go to processSettingRead', () => {
    const {ws, machine} = startConnected();
    ws.receiveBinary('$10=1\n');
    expect(machine.processSettingRead).toHaveBeenCalledWith('$10=1');
  });

  test('a Grbl banner (controller reset) cancels probing, restarts reporting and resets machine state', () => {
    const {ws, probe, reporting, machine, messages} = startConnected();
    reporting.start.mockClear();
    ws.receiveBinary("Grbl 3.7 [FluidNC v3.7.8 (wifi) '$' for help]\n");
    expect(probe.cancel).toHaveBeenCalledWith();
    expect(reporting.start).toHaveBeenCalledTimes(1);
    expect(machine.onControllerReset).toHaveBeenCalledTimes(1);
    // FluidNC flushed its input, so queued commands will never be answered (bug 15)
    expect(require('./http').dropPendingCommands).toHaveBeenCalledWith('Reset');
    expect(messages.message).toHaveBeenCalledWith("Grbl 3.7 [FluidNC v3.7.8 (wifi) '$' for help]");
  });

  test('unrecognised lines are shown as plain messages', () => {
    const {ws, messages} = startConnected();
    ws.receiveBinary('something else\n');
    expect(messages.message).toHaveBeenCalledWith('something else');
  });

  describe('[MSG:...] lines', () => {
    test('INFO is unwrapped and shown as info', () => {
      const {ws, messages} = startConnected();
      ws.receiveBinary('[MSG:INFO: Homing done]\n');
      expect(messages.info).toHaveBeenCalledWith('Homing done');
      expect(messages.message).not.toHaveBeenCalled();
    });

    test('MSG, prefix is stripped', () => {
      const {ws, messages} = startConnected();
      ws.receiveBinary('[MSG:MSG, Program paused]\n');
      expect(messages.info).toHaveBeenCalledWith('Program paused');
    });

    test('other messages are shown as info verbatim', () => {
      const {ws, messages} = startConnected();
      ws.receiveBinary('[MSG:Pgm End]\n');
      expect(messages.info).toHaveBeenCalledWith('Pgm End');
    });

    test('ERR is shown as error without marking a critical alarm', () => {
      const {ws, messages, machine} = startConnected();
      ws.receiveBinary('[MSG:ERR: Bad config]\n');
      expect(messages.error).toHaveBeenCalledWith('Bad config');
      expect(machine.markCriticalAlarm).not.toHaveBeenCalled();
    });

    test('ERR asking for a reset marks a critical alarm', () => {
      const {ws, messages, machine} = startConnected();
      ws.receiveBinary('[MSG:ERR: E-Stop. Reset to continue]\n');
      expect(machine.markCriticalAlarm).toHaveBeenCalledTimes(1);
      expect(messages.error).toHaveBeenCalledWith('E-Stop. Reset to continue');
    });
  });

  describe('errors and alarms', () => {
    test('error: fails the pending command and opens the messages drawer', () => {
      const {ws, http, messages, probe} = startConnected();
      ws.receiveBinary('error:20\n');
      expect(http.processCommandError).toHaveBeenCalledWith('error:20');
      expect(messages.error).toHaveBeenCalledWith('error:20');
      expect(messages.message).not.toHaveBeenCalled();
      expect(probe.cancel).not.toHaveBeenCalled();
    });

    test('error: while probing cancels the probe', () => {
      const {ws, probe} = startConnected();
      probe.isCurrentlyProbing.mockReturnValue(true);
      ws.receiveBinary('error:9\n');
      expect(probe.cancel).toHaveBeenCalledWith('error:9');
    });

    test.each([1, 2, 13])('ALARM:%i marks a critical alarm', code => {
      const {ws, machine, messages} = startConnected();
      ws.receiveBinary(`ALARM:${code}\n`);
      expect(machine.markCriticalAlarm).toHaveBeenCalledTimes(1);
      expect(messages.error).toHaveBeenCalledWith(`ALARM:${code}`);
      expect(messages.message).not.toHaveBeenCalled();
    });

    test.each([3, 6, 10])('ALARM:%i is a normal (non-critical) alarm', code => {
      const {ws, machine, messages} = startConnected();
      ws.receiveBinary(`ALARM:${code}\n`);
      expect(machine.markCriticalAlarm).not.toHaveBeenCalled();
      expect(messages.error).toHaveBeenCalledWith(`ALARM:${code}`);
    });

    test('ALARM while probing cancels the probe', () => {
      const {ws, probe} = startConnected();
      probe.isCurrentlyProbing.mockReturnValue(true);
      ws.receiveBinary('ALARM:4\n');
      expect(probe.cancel).toHaveBeenCalledWith('ALARM:4');
    });

    test.each(['Hold:0', 'Door:1'])('%s cancels probing and is shown as a message', msg => {
      const {ws, probe, messages, machine} = startConnected();
      probe.isCurrentlyProbing.mockReturnValue(true);
      ws.receiveBinary(msg + '\n');
      expect(probe.cancel).toHaveBeenCalledWith(msg);
      expect(machine.markCriticalAlarm).not.toHaveBeenCalled();
      expect(messages.message).toHaveBeenCalledWith(msg);
      expect(messages.error).not.toHaveBeenCalled();
    });

    test('Hold when not probing does not cancel', () => {
      const {ws, probe} = startConnected();
      ws.receiveBinary('Hold:0\n');
      expect(probe.cancel).not.toHaveBeenCalled();
    });
  });
});

describe('protocol (text) message routing', () => {
  test('CURRENT_ID sets the page id', () => {
    const {ws, http} = startConnected();
    ws.receiveText('CURRENT_ID:17');
    expect(http.setPageId).toHaveBeenCalledWith('17');
  });

  test('PING sets the page id', () => {
    const {ws, http} = startConnected();
    ws.receiveText('PING:5');
    expect(http.setPageId).toHaveBeenCalledWith('5');
  });

  // The first PING starts the 10 s heartbeat check, once.
  test('the first PING starts a single heartbeat check interval', () => {
    const {ws} = startConnected();
    const before = jest.getTimerCount();
    ws.receiveText('PING:5');
    expect(jest.getTimerCount()).toBe(before + 1);
    ws.receiveText('PING:6');
    expect(jest.getTimerCount()).toBe(before + 1);
  });

  test('ACTIVE_ID only reacts when another page became active', () => {
    const {ws, http} = startConnected();
    http.getPageId.mockReturnValue('3');
    ws.receiveText('ACTIVE_ID:3');
    expect(logSpy).not.toHaveBeenCalledWith('ACTIVE_ID = 3');
    ws.receiveText('ACTIVE_ID:4');
    expect(logSpy).toHaveBeenCalledWith('ACTIVE_ID = 3');
  });

  test('DHT data from another page is handled', () => {
    const {ws, http} = startConnected();
    http.getPageId.mockReturnValue('1');
    ws.receiveText('DHT:21.5');
    expect(logSpy).toHaveBeenCalledWith('DHT data invalid: 21.5');
    logSpy.mockClear();
    ws.receiveText('DHT:1');
    expect(logSpy).not.toHaveBeenCalled();
  });

  test('ERROR cancels the current upload', () => {
    const {ws, http} = startConnected();
    ws.receiveText('ERROR:3:Upload failed');
    expect(http.CancelCurrentUpload).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith('Protocol Err: Upload failed code:3');
  });

  test('MSG is logged', () => {
    const {ws, http} = startConnected();
    ws.receiveText('MSG:1:Upload done');
    expect(logSpy).toHaveBeenCalledWith('Protocol Msg: Upload done code:1');
    expect(http.CancelCurrentUpload).not.toHaveBeenCalled();
  });

  test('text without a name:value pair and unknown names are ignored', () => {
    const {ws, http, messages} = startConnected();
    ws.receiveText('garbage');
    ws.receiveText('UNKNOWN:1');
    expect(http.setPageId).not.toHaveBeenCalled();
    expect(http.CancelCurrentUpload).not.toHaveBeenCalled();
    expect(messages.message).not.toHaveBeenCalled();
  });

  test('text messages also count as reports for connection monitoring', () => {
    const {ws, preferences, connectdlg} = startConnected({open: false});
    preferences.connectionMonitoring.mockReturnValue(1);
    ws.open();
    for (let i = 0; i < 5; i++) {
      jest.advanceTimersByTime(800);
      ws.receiveText('PING:1');
    }
    expect(connectdlg.disableUI).not.toHaveBeenCalled();
  });
});

describe('parseControllerFrame', () => {
  test('decodes ArrayBuffer and Uint8Array input', () => {
    const {socket} = load();
    const bytes = new Uint8Array([0x6f, 0x6b, 0x0d, 0x0a, 0x20, 0x0a, 0x24, 0x31, 0x30, 0x3d, 0x31]);
    expect(socket.parseControllerFrame(bytes)).toEqual(['ok', '$10=1']);
    expect(socket.parseControllerFrame(bytes.buffer as ArrayBuffer)).toEqual(['ok', '$10=1']);
    expect(socket.parseControllerFrame(new Uint8Array([]))).toEqual([]);
  });
});

describe('Handle_DHT', () => {
  test('logs invalid data and accepts "temp humidity" pairs', () => {
    const {socket} = load();
    socket.Handle_DHT('21.5 40');
    expect(logSpy).not.toHaveBeenCalled();
    socket.Handle_DHT('21.5');
    expect(logSpy).toHaveBeenCalledWith('DHT data invalid: 21.5');
  });

  test('Disable_interface is a no-op', () => {
    const {socket} = load();
    expect(() => socket.Disable_interface(true)).not.toThrow();
  });
});
