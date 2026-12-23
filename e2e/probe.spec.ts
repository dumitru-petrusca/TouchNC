import {expect, reloadUI, test} from './fixtures';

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

  test('[E60] [R122] structured tool geometry persists in LocalFS tools.json across reloads', async ({ui, sim}) => {
    const enterNum = async (value: string) => {
      const pad = ui.locator('.numpad');
      await expect(pad).toBeVisible();
      await pad.getByRole('button', {name: 'C', exact: true}).click();
      for (const ch of value) {
        await pad.getByRole('button', {name: ch, exact: true}).click();
      }
      await pad.getByRole('button', {name: 'Set'}).click();
      await expect(pad).toBeHidden();
    };

    await sim.command('T1 M6');
    await ui.locator('#Tools').click();
    await ui.locator('#tools-tab-geometry').click();
    await ui.locator('#tool-type').selectOption('WOODRUFF');
    await ui.locator('#tool-diameter').click();
    await enterNum('12');
    await ui.locator('#tool-flute-length').click();
    await enterNum('4');
    await ui.locator('#tool-material').selectOption('Carbide');

    await expect(ui.locator('#tool-diameter .numFieldInlineValue')).toHaveText('12.00');
    await expect(ui.locator('#tool-flute-length .numFieldInlineValue')).toHaveText('4.00');
    await expect(ui.locator('#tools-list .toolsRow').first()).toContainText('\u00d812');

    // Reload the app and verify tools.json is restored from controller LocalFS
    await reloadUI(ui);
    await ui.locator('#Tools').waitFor();
    await ui.locator('#Tools').click();
    await ui.locator('#tools-tab-geometry').click();
    await expect(ui.locator('#tool-type')).toHaveValue('WOODRUFF');
    await expect(ui.locator('#tool-diameter .numFieldInlineValue')).toHaveText('12.00');
    await expect(ui.locator('#tool-flute-length .numFieldInlineValue')).toHaveText('4.00');
    await expect(ui.locator('#tool-material')).toHaveValue('Carbide');
  });
});
