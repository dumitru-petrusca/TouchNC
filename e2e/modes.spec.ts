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

  test('the WCS button steps through G54-G59', async ({ui, sim}) => {
    await ui.locator('#wpos-label').click();
    await expect(ui.locator('#wpos-label')).toHaveText('G55');
    await ui.locator('#wpos-label').click();
    await expect(ui.locator('#wpos-label')).toHaveText('G56');
    await sim.waitFor(s => expect(s.modal.wcs).toBe('G56'));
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
