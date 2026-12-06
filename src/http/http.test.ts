import {sendCommand, serverUrl, setServerUrl} from './http';

describe('http encoding and serverUrl', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('sendCommand uses encodeURIComponent so +, &, # are preserved', async () => {
    const urls: string[] = [];
    global.fetch = jest.fn(async (url: any) => {
      urls.push(String(url));
      return {ok: true, text: async () => 'ok'} as any;
    });

    await sendCommand('G0 X[1+2] #1 #2 &a');
    expect(urls[0]).toContain('commandText=' + encodeURIComponent('G0 X[1+2] #1 #2 &a'));
    expect(urls[0]).not.toContain('X[1+2]');
  });

  test('setServerUrl works even if window.serverUrl is read-only', () => {
    Object.defineProperty(window, 'serverUrl', {value: undefined, writable: false, configurable: true});
    setServerUrl('http://10.0.0.122/');
    expect(serverUrl('/files')).toBe('http://10.0.0.122/files');
  });
});
