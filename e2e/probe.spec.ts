import {expect, test} from './fixtures';

test.describe('tool length measurement', () => {
  test('Measure T1 probes down, sets work Z and retracts', async ({ui, sim}) => {
    await sim.command('T1 M6');  // the controller has T1 loaded
    await ui.locator('#Tools').click();
    const measure = ui.locator('#tools-measure');
    await expect(measure).toContainText('Measure T1');
    await expect(measure).toBeEnabled();
    await sim.clearCommands();

    await measure.click();
    // probe surface at machine Z -30; plate thickness 0, retract 10 (PREFERENCES)
    await sim.waitFor(s => {
      expect(s.prb_ok).toBe(1);
      expect(s.prb[2]).toBeCloseTo(-30);
      expect(s.wcs.G54[2]).toBeCloseTo(-30);
      expect(s.state).toBe('Idle');
      expect(s.mpos[2]).toBeCloseTo(-20);
    }, 20_000);
    await expect(ui.locator('#wpos-z')).toHaveText('10.00');

    const sent = await sim.commands();
    expect(sent).toContain('G38.6 Z-50 F100 P0');
    expect(sent).toContain('$J=G91 G21 F1000 Z10');
    expect(sent.some(c => c.startsWith('$T1='))).toBe(true);
    await ui.locator('#messages-toggle').click();
    await expect(ui.locator('#messages-drawer-log')).toContainText('T1 measured');
  });

  test('a probe that never touches shows an error', async ({ui, sim}) => {
    await sim.set({probe_z: -200});  // out of reach of the 50 mm travel
    await sim.command('T1 M6');
    await ui.locator('#Tools').click();
    await expect(ui.locator('#tools-measure')).toBeEnabled();
    await ui.locator('#tools-measure').click();
    await sim.waitFor(s => expect(s.state).toBe('Alarm'), 20_000);
    await expect(ui.getByText('Probe failed')).toBeVisible();
  });
});
