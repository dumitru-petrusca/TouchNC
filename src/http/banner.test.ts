import {bannerFirmware, isRawBanner, resetEventLabel, resetLogMessage} from './banner';

describe('controller reset banner', () => {
  const banner = "Grbl 3.9 [FluidNC v3.9.6 (simulator) '$' for help]";

  test('[E376] [R7] [M93] the messages log and the Flight Recorder never show "Grbl"', () => {
    expect(bannerFirmware(banner)).toBe('FluidNC v3.9.6 (simulator)');
    expect(resetLogMessage(banner)).toBe('FluidNC v3.9.6 (simulator) reset');
    expect(resetEventLabel(banner)).toBe('Controller reset (FluidNC v3.9.6)');
    expect(resetEventLabel("Grbl 3.7 [FluidNC v3.7.8 (wifi) '$' for help]")).toBe('Controller reset (FluidNC v3.7.8)');
    expect(isRawBanner(banner)).toBe(true);
    expect(isRawBanner('Controller reset')).toBe(false);
  });

  test('[R364] [M93] a banner without a FluidNC part falls back to Controller reset', () => {
    expect(resetLogMessage("Grbl 1.1h ['$' for help]")).toBe('Controller reset');
    expect(resetEventLabel("Grbl 1.1h ['$' for help]")).toBe('Controller reset');
    expect(resetEventLabel('Grbl 3.9')).toBe('Controller reset');
    for (const text of [resetLogMessage(banner), resetEventLabel(banner)]) {
      expect(text).not.toMatch(/grbl/i);
    }
  });
});
