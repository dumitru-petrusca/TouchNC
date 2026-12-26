export {};

// Tests for the WebSocket connection watchdog and incoming message routing. (Startup, which used
// to live here, is tested in main.test.ts.) socket.ts keeps module-level state, so every test
// loads a fresh copy of the module (and fresh copies of the mocked collaborators).
jest.mock('../machine/machine', () => ({
  markCriticalAlarm: jest.fn(),
  onControllerReset: jest.fn(),
  processMachineState: jest.fn(),
  processSettingRead: jest.fn(),
}));
jest.mock('../machine/tools', () => ({processTool: jest.fn(), processTools: jest.fn()}));
jest.mock('./firmware', () => ({firmware: {port: 81}}));
jest.mock('./http', () => ({
  dropPendingCommands: jest.fn(),
  processCommandCompletion: jest.fn(),
  processCommandError: jest.fn(),
  serverUrl: jest.fn(() => 'http://fluidnc.local'),
  setPageId: jest.fn(),
}));
jest.mock('../machine/probe', () => ({
  probe: {processProbeResult: jest.fn(), isCurrentlyProbing: jest.fn(() => false), cancel: jest.fn()},
}));
jest.mock('../machine/modal', () => ({processModal: jest.fn()}));
jest.mock('../messages/messages', () => ({
  messages: {error: jest.fn(), info: jest.fn(), message: jest.fn()},
}));
jest.mock('../events/eventbus', () => ({
  startupChannel: {sendEvent: jest.fn()},
  restartChannel: {register: jest.fn()},
  connectionChannel: {sendEvent: jest.fn()},
}));
jest.mock('../config/preferences', () => ({
  ConnectionMonitoring: {None: 0, Report: 1},
  preferences: {
    connectionMonitoring: jest.fn(() => 0),
    recoveryPeriod: jest.fn(() => 1000),
  },
}));
jest.mock('./reporting', () => ({reporting: {start: jest.fn()}}));
jest.mock('../machine/flightRecorder', () => ({
  flightRecorder: {
    processParamLine: jest.fn(),
    recordProbe: jest.fn(),
    recordAlarm: jest.fn(),
    recordError: jest.fn(),
    recordReset: jest.fn(),
    recordControllerMessage: jest.fn(),
  },
}));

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

type Mod = typeof import('./socket');

interface Ctx {
  socket: Mod;
  onOpen: jest.Mock;
  machine: any;
  tools: any;
  links: {lost: () => number, opened: () => number};
  connection: typeof import('./connection');
  http: any;
  probe: any;
  modal: any;
  messages: any;
  eventbus: any;
  preferences: any;
  reporting: any;
  flightRecorder: any;
}

function load(): Ctx {
  jest.resetModules();
  const socket = require('./socket') as Mod;
  return {
    socket,
    onOpen: jest.fn(),
    machine: require('../machine/machine'),
    tools: require('../machine/tools'),
    // the connection was lost (false) or opened (true): what main.ts locks and unlocks the tabs from
    links: {
      lost: () => require('../events/eventbus').connectionChannel.sendEvent.mock.calls.filter((c: any[]) => c[0] === false).length,
      opened: () => require('../events/eventbus').connectionChannel.sendEvent.mock.calls.filter((c: any[]) => c[0] === true).length,
    },
    connection: require('./connection'),
    http: require('./http'),
    probe: require('../machine/probe').probe,
    modal: require('../machine/modal'),
    messages: require('../messages/messages').messages,
    eventbus: require('../events/eventbus'),
    preferences: require('../config/preferences').preferences,
    reporting: require('./reporting').reporting,
    flightRecorder: require('../machine/flightRecorder').flightRecorder,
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
  (globalThis as any).WebSocket = FakeWebSocket;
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
  ctx.socket.setupSocketWatchdog(ctx.onOpen);
  jest.advanceTimersByTime(100);
  expect(FakeWebSocket.instances).toHaveLength(1);
  const ws = FakeWebSocket.instances[0];
  if (opts.open !== false) {
    ws.open();
  }
  return {...ctx, ws};
}

describe('setup', () => {
  test('importing socket.ts has no side effects', () => {
    const ctx = load();
    expect(ctx.eventbus.restartChannel.register).not.toHaveBeenCalled();
    jest.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  test('initSocket registers disconnect on the restart channel', () => {
    const ctx = load();
    ctx.socket.initSocket();
    expect(ctx.eventbus.restartChannel.register).toHaveBeenCalledWith(ctx.socket.disconnect);
  });

  test('the watchdog opens the socket on its first tick', () => {
    const ctx = load();
    ctx.socket.setupSocketWatchdog(ctx.onOpen);
    expect(FakeWebSocket.instances).toHaveLength(0);
    jest.advanceTimersByTime(100);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe('ws://fluidnc.local:81');
    expect(ws.protocols).toEqual(['arduino']);
    expect(ws.binaryType).toBe('arraybuffer');
  });
});

describe('connection watchdog', () => {
  test('[R3] [R220] on open goes online first, then calls the open handler (main.ts queries the controller), starts reporting and announces startup', () => {
    const {ws, onOpen, reporting, links, eventbus} = startConnected({open: false});
    expect(onOpen).not.toHaveBeenCalled();
    reporting.start.mockImplementation(() => expect(onOpen).toHaveBeenCalled());  // the controller is queried first
    onOpen.mockImplementation(() => expect(links.opened()).toBe(1));  // commands may only go out while connected

    ws.open();

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(reporting.start).toHaveBeenCalledTimes(1);
    expect(links.opened()).toBe(1);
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

  test('[R4] [R220] a close while connected disconnects (cancels probing, goes offline) and reconnects after 2s', () => {
    const {ws, probe, links} = startConnected();

    ws.onclose!({target: ws});

    expect(probe.cancel).toHaveBeenCalledTimes(1);
    expect(links.lost()).toBe(1);
    expect(ws.close).toHaveBeenCalledTimes(1);
    // queued commands will get no reply on this connection (bug 15), and stale PAGEID is cleared ([R4])
    expect(require('./http').dropPendingCommands).toHaveBeenCalledWith('Disconnected');
    expect(require('./http').setPageId).toHaveBeenCalledWith('');

    jest.advanceTimersByTime(1900);
    expect(FakeWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(200);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('a close while still connecting just schedules a retry without touching the UI', () => {
    const {ws, links, probe} = startConnected({open: false});

    ws.onclose!({target: ws});

    expect(links.lost()).toBe(0);
    expect(probe.cancel).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1900);
    expect(FakeWebSocket.instances).toHaveLength(1);
    jest.advanceTimersByTime(200);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('[R266] stale socket reports cannot authorize writes on a new connection', () => {
    const {ws, machine, tools} = startConnected();
    ws.onclose!({target: ws});
    jest.advanceTimersByTime(2200);
    FakeWebSocket.instances[1].open();
    ws.receiveBinary('<Idle|MPos:0,0,0>\n[TOOLS:1,old,0]\n');
    expect(machine.processMachineState).not.toHaveBeenCalled();
    expect(tools.processTools).not.toHaveBeenCalled();
  });

  test('ignores close events from stale sockets', () => {
    const {ws, links} = startConnected();

    ws.onclose!({target: {}});

    expect(links.lost()).toBe(0);
    jest.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('an error while connected disconnects', () => {
    const {ws, links} = startConnected();

    ws.onerror!({target: ws});

    expect(links.lost()).toBe(1);
    expect(ws.close).toHaveBeenCalled();
    jest.advanceTimersByTime(2100);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('an error while connecting schedules a retry', () => {
    const {ws, links} = startConnected({open: false});

    ws.onerror!({target: ws});

    expect(links.lost()).toBe(0);
    jest.advanceTimersByTime(2100);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('ignores errors from stale sockets', () => {
    const {ws, links} = startConnected();

    ws.onerror!({target: {}});

    expect(links.lost()).toBe(0);
    jest.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('with report monitoring, disconnects when status reports stop for longer than the recovery period', () => {
    const {ws, preferences, links} = startConnected({open: false});
    preferences.connectionMonitoring.mockReturnValue(1);
    preferences.recoveryPeriod.mockReturnValue(1000);
    ws.open();

    // Reports keep arriving: stay connected.
    for (let i = 0; i < 10; i++) {
      jest.advanceTimersByTime(500);
      ws.receiveBinary('<Idle|MPos:0,0,0>\n');
    }
    expect(links.lost()).toBe(0);

    // Reports stop: disconnect after the recovery period.
    jest.advanceTimersByTime(1000);
    expect(links.lost()).toBe(0);
    jest.advanceTimersByTime(200);
    expect(links.lost()).toBe(1);
    expect(ws.close).toHaveBeenCalled();
  });

  test('a failing WebSocket constructor is logged and retried after 2s', () => {
    const ctx = load();
    FakeWebSocket.throwOnConstruct = true;
    ctx.socket.setupSocketWatchdog(ctx.onOpen);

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
    expect(ctx.connection.connectionStatus()).toBe(ctx.connection.ConnectionStatus.DISCONNECTED);
  });

  test('the restart channel listener closes the live socket', () => {
    const {ws, eventbus, links, socket} = startConnected();
    socket.initSocket();
    const listener = eventbus.restartChannel.register.mock.calls[0][0];

    listener();

    expect(ws.close).toHaveBeenCalled();
    expect(links.lost()).toBeGreaterThan(0);
    jest.advanceTimersByTime(2100);
    expect(FakeWebSocket.instances).toHaveLength(2);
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
    const {ws, probe, messages, flightRecorder} = startConnected();
    ws.receiveBinary('[PRB:0,0,-10:1]\n');
    expect(probe.processProbeResult).toHaveBeenCalledWith('[PRB:0,0,-10:1]');
    expect(flightRecorder.recordProbe).toHaveBeenCalledWith('[PRB:0,0,-10:1]');
    expect(messages.message).toHaveBeenCalledWith('[PRB:0,0,-10:1]');
  });

  test('[R7] [R301] $# parameter lines ([G54:], [G92:], [TLO:]) forward to flightRecorder', () => {
    const {ws, messages, flightRecorder} = startConnected();
    ws.receiveBinary('[G54:10.000,20.000,-100.000]\n[G92:0.000,0.000,0.000]\n[TLO:-12.500]\n');
    expect(flightRecorder.processParamLine.mock.calls).toEqual([
      ['[G54:10.000,20.000,-100.000]'],
      ['[G92:0.000,0.000,0.000]'],
      ['[TLO:-12.500]'],
    ]);
    expect(messages.message).toHaveBeenCalledWith('[G54:10.000,20.000,-100.000]');
    expect(messages.message).toHaveBeenCalledWith('[TLO:-12.500]');
  });

  test('$ setting reads go to processSettingRead', () => {
    const {ws, machine} = startConnected();
    ws.receiveBinary('$10=1\n');
    expect(machine.processSettingRead).toHaveBeenCalledWith('$10=1');
  });

  test('[E376] [R7] [M93] a Grbl banner (controller reset) cancels probing, restarts reporting and resets machine state', () => {
    const {ws, probe, reporting, machine, messages, flightRecorder} = startConnected();
    reporting.start.mockClear();
    ws.receiveBinary("Grbl 3.7 [FluidNC v3.7.8 (wifi) '$' for help]\n");
    expect(flightRecorder.recordReset).toHaveBeenCalledWith("Grbl 3.7 [FluidNC v3.7.8 (wifi) '$' for help]");
    expect(probe.cancel).toHaveBeenCalledWith();
    expect(reporting.start).toHaveBeenCalledTimes(1);
    expect(machine.onControllerReset).toHaveBeenCalledTimes(1);
    // FluidNC flushed its input, so queued commands will never be answered (bug 15)
    expect(require('./http').dropPendingCommands).toHaveBeenCalledWith('Reset');
    // the messages log never shows the protocol's "Grbl" word
    expect(messages.message).toHaveBeenCalledWith('FluidNC v3.7.8 (wifi) reset');
    expect(messages.message).not.toHaveBeenCalledWith(expect.stringContaining('Grbl'));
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
      const {ws, messages, machine, flightRecorder} = startConnected();
      ws.receiveBinary('[MSG:ERR: E-Stop. Reset to continue]\n');
      expect(machine.markCriticalAlarm).toHaveBeenCalledTimes(1);
      expect(messages.error).toHaveBeenCalledWith('E-Stop. Reset to continue');
      expect(flightRecorder.recordControllerMessage).toHaveBeenCalledWith('[MSG:ERR: E-Stop. Reset to continue]');
    });

    test('[R301] [MSG:...] File job error forwards to flightRecorder', () => {
      const {ws, flightRecorder} = startConnected();
      ws.receiveBinary('[MSG:ERR: File job error:20 at line 42]\n');
      expect(flightRecorder.recordControllerMessage).toHaveBeenCalledWith('[MSG:ERR: File job error:20 at line 42]');
    });
  });

  describe('errors and alarms', () => {
    test('error: fails the pending command and opens the messages drawer', () => {
      const {ws, http, messages, probe, flightRecorder} = startConnected();
      ws.receiveBinary('error:20\n');
      expect(flightRecorder.recordError).toHaveBeenCalledWith('error:20');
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
      const {ws, machine, messages, flightRecorder} = startConnected();
      ws.receiveBinary(`ALARM:${code}\n`);
      expect(flightRecorder.recordAlarm).toHaveBeenCalledWith(`ALARM:${code}`);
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
      const {ws, probe, messages, machine, flightRecorder} = startConnected();
      probe.isCurrentlyProbing.mockReturnValue(true);
      ws.receiveBinary(msg + '\n');
      expect(probe.cancel).toHaveBeenCalledWith(msg);
      expect(flightRecorder.recordControllerMessage).toHaveBeenCalledWith(msg);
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
  test('[R6] CURRENT_ID and currentID set the page id', () => {
    const {ws, http} = startConnected();
    ws.receiveText('CURRENT_ID:17');
    ws.receiveText('currentID:23');
    expect(http.setPageId).toHaveBeenCalledWith('17');
    expect(http.setPageId).toHaveBeenCalledWith('23');
  });

  test('PING sets the page id', () => {
    const {ws, http} = startConnected();
    ws.receiveText('PING:5');
    expect(http.setPageId).toHaveBeenCalledWith('5');
  });

  // Liveness is the watchdog's job (any message counts as a report), so PING starts no timer of its own.
  test('PING starts no heartbeat timer', () => {
    const {ws} = startConnected();
    const before = jest.getTimerCount();
    ws.receiveText('PING:5');
    ws.receiveText('PING:6');
    expect(jest.getTimerCount()).toBe(before);
  });

  test('ESP3D-only ACTIVE_ID and DHT messages are ignored', () => {
    const {ws, http, messages} = startConnected();
    logSpy.mockClear();
    ws.receiveText('ACTIVE_ID:4');
    ws.receiveText('DHT:21.5 40');
    expect(http.setPageId).not.toHaveBeenCalled();
    expect(messages.message).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  test('ERROR is logged', () => {
    const {ws} = startConnected();
    ws.receiveText('ERROR:3:Upload failed');
    expect(logSpy).toHaveBeenCalledWith('Protocol Err: Upload failed code:3');
  });

  test('MSG is logged', () => {
    const {ws} = startConnected();
    ws.receiveText('MSG:1:Upload done');
    expect(logSpy).toHaveBeenCalledWith('Protocol Msg: Upload done code:1');
  });

  test('text without a name:value pair and unknown names are ignored', () => {
    const {ws, http, messages} = startConnected();
    ws.receiveText('garbage');
    ws.receiveText('UNKNOWN:1');
    expect(http.setPageId).not.toHaveBeenCalled();
    expect(messages.message).not.toHaveBeenCalled();
  });

  test('text messages also count as reports for connection monitoring', () => {
    const {ws, preferences, links} = startConnected({open: false});
    preferences.connectionMonitoring.mockReturnValue(1);
    ws.open();
    for (let i = 0; i < 5; i++) {
      jest.advanceTimersByTime(800);
      ws.receiveText('PING:1');
    }
    expect(links.lost()).toBe(0);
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
