// Puts the computer to sleep for the Electron app's `Sleep computer` menu item ([R401], [C3]).
const {execFile} = require('child_process');

/**
 * The command that suspends the computer (sleep, not hibernate) on `platform`, or undefined.
 * Windows: SetSuspendState('Suspend') rather than rundll32 powrprof.dll, which hibernates when
 * hibernation is enabled.
 */
function sleepCommand(platform) {
  switch (platform) {
    case 'win32':
      return {
        file: 'powershell.exe',
        args: ['-NoProfile', '-NonInteractive', '-Command',
          "Add-Type -AssemblyName System.Windows.Forms; " +
          "if (-not [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)) { exit 1 }"],
      };
    case 'darwin':
      return {file: 'pmset', args: ['sleepnow']};
    case 'linux':
      return {file: 'systemctl', args: ['suspend']};
    default:
      return undefined;
  }
}

/**
 * Suspends the computer; resolves `{ok: true}` (on Windows once it wakes again) or
 * `{ok: false, error}` when the command is missing or fails. `run` is child_process.execFile.
 */
function sleepComputer(platform = process.platform, run = execFile) {
  const cmd = sleepCommand(platform);
  if (!cmd) {
    return Promise.resolve({ok: false, error: `not supported on ${platform}`});
  }
  return new Promise(resolve => {
    try {
      run(cmd.file, cmd.args, {windowsHide: true}, err =>
          resolve(err ? {ok: false, error: String(err.message || err)} : {ok: true}));
    } catch (e) {
      resolve({ok: false, error: String((e && e.message) || e)});
    }
  });
}

module.exports = {sleepCommand, sleepComputer};
