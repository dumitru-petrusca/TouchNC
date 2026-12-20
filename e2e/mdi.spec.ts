import {expect, reloadUI, test} from './fixtures';

test.describe('MDI', () => {
  test('sends a typed line with Enter and the machine moves', async ({ui, sim}) => {
    const line = ui.locator('#manual-mdi-0');
    await line.fill('G0 X10 Y5');
    await line.press('Enter');
    await sim.waitFor(s => {
      expect(s.state).toBe('Idle');
      expect(s.mpos[0]).toBeCloseTo(10);
      expect(s.mpos[1]).toBeCloseTo(5);
    });
    await expect(ui.locator('#wpos-x')).toHaveText('10.00');
    await expect(ui.locator('#wpos-y')).toHaveText('5.00');
  });

  test('the ▶ button sends the line next to it', async ({ui, sim}) => {
    await ui.locator('#manual-mdi-2').fill('G0 Z-3');
    await ui.locator('#btn_manual-mdi-2').click();
    await sim.waitFor(s => expect(s.mpos[2]).toBeCloseTo(-3));
    expect(await sim.commands()).toContain('G0 Z-3');
  });

  test('keeps the lines after a reload', async ({ui, sim}) => {
    await ui.locator('#manual-mdi-1').fill('G0 X1');
    await ui.locator('#manual-mdi-1').press('Enter');
    await reloadUI(ui);
    await expect(ui.locator('#manual-mdi-1')).toHaveValue('G0 X1');
  });

  test('shows the controller error for a rejected line', async ({ui}) => {
    await ui.locator('#manual-mdi-0').fill('G5');  // unsupported
    await ui.locator('#manual-mdi-0').press('Enter');
    await ui.locator('#messages-toggle').click();
    await expect(ui.locator('#messages-drawer-log')).toContainText(/Unsupported command|error:20|Error 20/i);
  });
});
