jest.mock('../http/http', () => ({
  sendHttpRequest: jest.fn(),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../http/connection', () => ({
  isOffline: jest.fn(() => false),
}));
jest.mock('../messages/messages', () => ({
  messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn()},
}));

import {sendHttpRequest, writeFile} from '../http/http';
import {isOffline} from '../http/connection';
import {
  getMachineProfile, loadMachineProfile, MACHINE_PROFILE_FILE_NAME, resetMachineProfile,
  saveMachineProfile, setMachineProfileForTests,
} from './machineProfile';

describe('machineProfile ([R270])', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    (isOffline as jest.Mock).mockReturnValue(false);
    setMachineProfileForTests();
  });

  test('[R270] saves to machine.json and localStorage cache, and reloads from controller', async () => {
    const p = getMachineProfile();
    p.maxRpm = 5500;
    await saveMachineProfile(p);
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"maxRpm": 5500'));
    expect(localStorage.getItem('touchnc.machine.profile')).toContain('"maxRpm":5500');

    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({...p, maxRpm: 4800}));
    const loaded = await loadMachineProfile();
    expect(loaded.maxRpm).toBe(4800);
  });

  test('[R270] offline save updates localStorage without HTTP write, and reset restores defaults', async () => {
    (isOffline as jest.Mock).mockReturnValue(true);
    const p = getMachineProfile();
    p.maxRpm = 4200;
    await saveMachineProfile(p);
    expect(writeFile).not.toHaveBeenCalled();
    expect(getMachineProfile().maxRpm).toBe(4200);

    await resetMachineProfile();
    expect(getMachineProfile().maxRpm).toBe(8000);
  });
});
