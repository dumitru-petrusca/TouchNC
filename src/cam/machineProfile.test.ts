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

  test('[R270] saves machine profile fields to machine.json and localStorage cache, and reloads from controller', async () => {
    const p = getMachineProfile();
    expect([p.rigidity, p.spindlePowerW, p.maxRpm, p.maxFeedMmPerMin]).toEqual([5, 1500, 6000, 2000]);
    expect(p.materials.every(m => m.cuts.length == 0)).toBe(true);

    p.rigidity = 7;
    p.spindlePowerW = 2200;
    p.maxRpm = 5500;
    p.maxFeedMmPerMin = 1800;
    await saveMachineProfile(p);
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"maxRpm": 5500'));
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"rigidity": 7'));
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"spindlePowerW": 2200'));
    expect(localStorage.getItem('touchnc.machine.profile')).toContain('"maxRpm":5500');

    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({...p, maxRpm: 4800, rigidity: 8}));
    const loaded = await loadMachineProfile();
    expect(loaded.maxRpm).toBe(4800);
    expect(loaded.rigidity).toBe(8);
  });

  test('[R270] preserves saved overrides and defaults missing rigidity/spindlePowerW on legacy machine.json reload', async () => {
    const legacyJson = JSON.stringify({
      version: 1,
      maxRpm: 8000,
      materials: [{
        id: 'aluminum-6061',
        name: 'Aluminum (6061)',
        cuts: [{
          id: 'alu-em-14', presetId: 'endmill-1-4', category: 'endmill', diameterMm: 6.35, flutes: 3, cutterMaterial: 'Carbide',
          spindleRpm: 5000, feedMmPerMin: 900, plungePct: 28, stepdownMm: 4, stepoverPct: 40,
        }],
      }],
    });
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(legacyJson);
    const loaded = await loadMachineProfile();
    expect(loaded.rigidity).toBe(5);
    expect(loaded.spindlePowerW).toBe(1500);
    expect(loaded.maxRpm).toBe(8000);
    expect(loaded.maxFeedMmPerMin).toBe(2000);
    expect(loaded.materials[0].cuts).toHaveLength(1);
    expect(loaded.materials[0].cuts[0].presetId).toBe('endmill-1-4');
    expect(loaded.materials[0].cuts[0].spindleRpm).toBe(5000);
  });

  test('[R270] offline save updates localStorage without HTTP write, and reset restores defaults', async () => {
    (isOffline as jest.Mock).mockReturnValue(true);
    const p = getMachineProfile();
    p.maxRpm = 4200;
    p.rigidity = 3;
    await saveMachineProfile(p);
    expect(writeFile).not.toHaveBeenCalled();
    expect(getMachineProfile().maxRpm).toBe(4200);
    expect(getMachineProfile().rigidity).toBe(3);

    await resetMachineProfile();
    expect(getMachineProfile().maxRpm).toBe(6000);
    expect(getMachineProfile().rigidity).toBe(5);
    expect(getMachineProfile().spindlePowerW).toBe(1500);
    expect(getMachineProfile().maxFeedMmPerMin).toBe(2000);
  });

  test('[R270] machine-wide tool set edits save to machine.json and localStorage and reload; absent toolSet stays absent', async () => {
    expect(getMachineProfile().toolSet).toBeUndefined();
    const p = getMachineProfile();
    p.toolSet = [{presetId: 'endmill-1-4', category: 'endmill', diameterMm: 6, flutes: 2, cutterMaterial: 'HSS'}];
    await saveMachineProfile(p);
    expect(writeFile).toHaveBeenCalledWith(MACHINE_PROFILE_FILE_NAME, expect.stringContaining('"presetId": "endmill-1-4"'));
    expect(localStorage.getItem('touchnc.machine.profile')).toContain('"toolSet"');
    expect(getMachineProfile().toolSet).toEqual(p.toolSet);

    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({...p, toolSet: undefined}));
    expect((await loadMachineProfile()).toolSet).toBeUndefined();
  });
});
