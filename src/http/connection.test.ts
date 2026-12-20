export {};

// {connectionStatus} (connection.ts) and the command guard in http.ts that keeps everything silent while
// the WebSocket is down ([R221]). Each test loads fresh copies: the connection state is module state.

function load() {
  jest.resetModules();
  const connection = require('./connection') as typeof import('./connection');
  const http = require('./http') as typeof import('./http');
  const bus = require('../events/eventbus') as typeof import('../events/eventbus');
  return {connection, http, bus};
}

let fetchMock: jest.Mock;
const realFetch = global.fetch;

beforeEach(() => {
  fetchMock = jest.fn(() => Promise.resolve({ok: true, text: () => Promise.resolve('')}));
  global.fetch = fetchMock as any;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

describe('connection status', () => {
  test('[R220] is offline from startup until the socket opens, and tells connectionChannel on every open and loss', () => {
    const {connection, bus} = load();
    const events: boolean[] = [];
    bus.connectionChannel.register(e => events.push(e));
    expect(connection.isOffline()).toBe(false);  // not following the connection: unit tests of single modules

    connection.trackConnection();
    expect(connection.isOffline()).toBe(true);
    connection.setConnectionStatus(connection.ConnectionStatus.CONNECTING);
    expect(connection.isOffline()).toBe(true);
    expect(events).toEqual([]);  // still not connected

    connection.setConnectionStatus(connection.ConnectionStatus.CONNECTED);
    expect(connection.isOffline()).toBe(false);
    connection.setConnectionStatus(connection.ConnectionStatus.DISCONNECTED);
    connection.setConnectionStatus(connection.ConnectionStatus.CONNECTING);
    expect(events).toEqual([true, false]);
  });
});

describe('no commands while disconnected', () => {
  test('[E170] [R221] [I4] line and real-time commands are refused with "Disconnected" and nothing is sent', async () => {
    const {connection, http} = load();
    connection.trackConnection();

    await expect(http.sendCommand('G0 X10')).rejects.toBe('Disconnected');
    await expect(http.sendCommand('?')).rejects.toBe('Disconnected');
    await expect(http.sendCommand('!')).rejects.toBe('Disconnected');
    await expect(http.sendCommand('\x18')).rejects.toBe('Disconnected');
    await expect(http.sendCommandAndGetStatus('$H')).rejects.toBe('Disconnected');
    expect(fetchMock).not.toHaveBeenCalled();

    // plain requests (the [ESP800] handshake, LocalFS reads) still go
    await http.sendHttpRequest('/command?plain=%5BESP800%5D');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('[E170] [R221] once the socket is open, commands are sent again', async () => {
    const {connection, http} = load();
    connection.trackConnection();
    connection.setConnectionStatus(connection.ConnectionStatus.CONNECTED);

    const sent = http.sendCommand('G0 X10');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain('/command?commandText=G0%20X10');
    http.dropPendingCommands('test');
    await expect(sent).rejects.toBe('test');
  });

  test('[R221] [R4] a loss drops what was queued; later sends are refused', async () => {
    const {connection, http} = load();
    connection.trackConnection();
    connection.setConnectionStatus(connection.ConnectionStatus.CONNECTED);
    const queued = http.sendCommand('G1 X1 F100');
    http.dropPendingCommands('Disconnected');
    connection.setConnectionStatus(connection.ConnectionStatus.DISCONNECTED);

    await expect(queued).rejects.toBe('Disconnected');
    await expect(http.sendCommand('G1 X2')).rejects.toBe('Disconnected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
