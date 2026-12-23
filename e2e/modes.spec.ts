import {expect, test} from './fixtures';

test.describe('mode buttons', () => {
  test('units switch between mm and inches', async ({ui, sim}) => {
    await sim.set({mpos: [25.4, 0, 0]});
    await expect(ui.locator('#wpos-x')).toHaveText('25.40');

    await ui.locator('#units').click();
    await expect(ui.locator('#units')).toHaveText('in');
    await sim.waitFor(s => expect(s.modal.units).toBe('G20'));
    await expect(ui.locator('#wpos-x')).toHaveText('1.000');

    await ui.locator('#units').click();
    await expect(ui.locator('#units')).toHaveText('mm');
    await expect(ui.locator('#wpos-x')).toHaveText('25.40');
  });

  test('[P1] [R20] the nav bar has no work offset selector (TouchNC uses only G54)', async ({ui}) => {
    await expect(ui.locator('#units')).toBeVisible();
    await expect(ui.locator('#distance')).toBeVisible();
    await expect(ui.locator('#wpos-label')).toHaveCount(0);
  });

  test('distance mode toggles between ABS and INC', async ({ui, sim}) => {
    await ui.locator('#distance').click();
    await sim.waitFor(s => expect(s.modal.distance).toBe('G91'));
    await expect(ui.locator('#distance')).toHaveText('INC');
    await ui.locator('#distance').click();
    await sim.waitFor(s => expect(s.modal.distance).toBe('G90'));
    await expect(ui.locator('#distance')).toHaveText('ABS');
  });

  test('spindle and coolant buttons switch them on and off', async ({ui, sim}) => {
    await ui.locator('#spindle').click();
    await sim.waitFor(s => expect(s.modal.spindle).toBe('M3'));
    await ui.locator('#coolant').click();
    await sim.waitFor(s => expect(s.modal.mist).toBe(true));

    await ui.locator('#spindle').click();
    await sim.waitFor(s => expect(s.modal.spindle).toBe('M5'));
    await ui.locator('#coolant').click();
    await sim.waitFor(s => expect(s.modal.mist).toBe(false));
  });
});
