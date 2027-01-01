const {sleepCommand, sleepComputer} = require('../../systemSleep.cjs');

describe('systemSleep.cjs ([R401], [C3])', () => {
  test('[R401] sleeps (suspend, not hibernate) with the platform command', () => {
    const win = sleepCommand('win32');
    expect(win.file).toBe('powershell.exe');
    expect(win.args.join(' ')).toContain("SetSuspendState('Suspend', $false, $false)");
    expect(sleepCommand('darwin')).toEqual({file: 'pmset', args: ['sleepnow']});
    expect(sleepCommand('linux')).toEqual({file: 'systemctl', args: ['suspend']});
    expect(sleepCommand('aix')).toBeUndefined();
  });

  test('[R401] reports the command failing or the platform unsupported', async () => {
    const ok = jest.fn((_f: string, _a: string[], _o: any, cb: (e: any) => void) => cb(null));
    await expect(sleepComputer('linux', ok)).resolves.toEqual({ok: true});
    expect(ok.mock.calls[0][0]).toBe('systemctl');
    const fail = (_f: string, _a: string[], _o: any, cb: (e: any) => void) => cb(new Error('Access denied'));
    await expect(sleepComputer('win32', fail)).resolves.toEqual({ok: false, error: 'Access denied'});
    const missing = () => { throw new Error('spawn ENOENT'); };
    await expect(sleepComputer('darwin', missing)).resolves.toEqual({ok: false, error: 'spawn ENOENT'});
    await expect(sleepComputer('aix', ok)).resolves.toEqual({ok: false, error: 'not supported on aix'});
  });
});
