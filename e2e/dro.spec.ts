import {Page} from '@playwright/test';
import {expect, test} from './fixtures';

/** Types a value on the numpad that is open, e.g. "-12.5". */
async function typeOnNumpad(page: Page, value: string) {
  const pad = page.locator('.numpad');
  await expect(pad).toBeVisible();
  await pad.getByRole('button', {name: 'C', exact: true}).click();
  for (const ch of value.replace('-', '')) {
    await pad.getByRole('button', {name: ch, exact: true}).click();
  }
  if (value.startsWith('-')) {
    await pad.getByRole('button', {name: '+/-'}).click();
  }
  await expect(pad.locator('#numDisplay')).toHaveText(value);
}

test.describe('DRO buttons', () => {
  test('[U20] [R22] Zero in the axis dialog sets the work position of one axis to 0', async ({ui, sim}) => {
    await sim.set({mpos: [10, 20, -5]});
    await expect(ui.locator('#wpos-x')).toHaveText('10.00');

    await ui.locator('#wpos-x').click();
    await expect(ui.locator('.numpad')).toBeVisible();
    await expect(ui.locator('#numDisplay')).toHaveText('10');
    await ui.locator('#zero-x').click();
    await expect(ui.locator('.numpad')).toBeHidden();
    await expect(ui.locator('#wpos-x')).toHaveText('0.00');
    await expect(ui.locator('#wpos-y')).toHaveText('20.00');
    await expect(ui.locator('#mpos-x')).toHaveText('10.00');  // the machine did not move
    expect((await sim.state()).wcs.G54).toEqual([10, 0, 0]);
    expect(await sim.commands()).toContain('G10 L20 P1 X0');
    expect(await sim.commands()).not.toContain('G54');  // already in G54: no offset switch
  });

  test('[F2] [E232] [R272] [R22] Zero switches to G54 first when another work offset is active and writes G54', async ({ui, sim}) => {
    await sim.command('G10 L2 P2 X5');
    await sim.command('G55');  // e.g. left active by a program from another CAM system
    await ui.waitForTimeout(150);  // the [GC:] report of the switch reaches the UI (simulator ticks every 20 ms)
    await sim.set({mpos: [10, 20, -5]});
    await expect(ui.locator('#wpos-x')).toHaveText('5.00');  // the DRO shows G55 coordinates
    await sim.clearCommands();

    await ui.locator('#wpos-x').click();
    await ui.locator('#zero-x').click();
    await expect(ui.locator('.numpad')).toBeHidden();
    await expect(ui.locator('#wpos-x')).toHaveText('0.00');
    expect((await sim.commands()).filter(c => /^G(54|55|10)\b/.test(c))).toEqual(['G54', 'G10 L20 P1 X0']);
    const s = await sim.state();
    expect(s.modal.wcs).toBe('G54');
    expect(s.wcs.G54).toEqual([10, 0, 0]);
    expect(s.wcs.G55).toEqual([5, 0, 0]);  // the other offset is left alone
  });

  test('[U20] [R22] 1/2 in the axis dialog halves the work position', async ({ui, sim}) => {
    await sim.set({mpos: [0, 30, 0]});
    await expect(ui.locator('#wpos-y')).toHaveText('30.00');
    await ui.locator('#wpos-y').click();
    await expect(ui.locator('.numpad')).toBeVisible();
    await ui.locator('#half-y').click();
    await expect(ui.locator('.numpad')).toBeHidden();
    await expect(ui.locator('#wpos-y')).toHaveText('15.00');
    await expect(ui.locator('#mpos-y')).toHaveText('30.00');
  });

  test('[U20] [R22] Go to 0 in the axis dialog moves the axis to work zero', async ({ui, sim}) => {
    await sim.command('G10 L2 P1 X5');
    await sim.set({mpos: [40, 0, 0]});
    await expect(ui.locator('#wpos-x')).toHaveText('35.00');

    await ui.locator('#wpos-x').click();
    await expect(ui.locator('.numpad')).toBeVisible();
    await ui.locator('#goto0-x').click();
    await expect(ui.locator('.numpad')).toBeHidden();
    await sim.waitFor(s => {
      expect(s.state).toBe('Idle');
      expect(s.mpos[0]).toBeCloseTo(5);
    });
    await expect(ui.locator('#wpos-x')).toHaveText('0.00');
    expect(await sim.commands()).toContain('G90 G0 X0');
  });

  test('the numpad sets a work position', async ({ui, sim}) => {
    await sim.set({mpos: [0, 0, 10]});
    await ui.locator('#wpos-z').click();
    await typeOnNumpad(ui, '-12.5');
    await ui.locator('.numpad').getByRole('button', {name: 'Set', exact: true}).click();
    await expect(ui.locator('.numpad')).toBeHidden();
    await expect(ui.locator('#wpos-z')).toHaveText('-12.50');
    await expect(ui.locator('#mpos-z')).toHaveText('10.00');
  });

  test('the numpad moves an axis to a typed position', async ({ui, sim}) => {
    await ui.locator('#wpos-y').click();
    await typeOnNumpad(ui, '25');
    await ui.locator('.numpad').getByRole('button', {name: 'Go', exact: true}).click();
    await sim.waitFor(s => {
      expect(s.state).toBe('Idle');
      expect(s.mpos[1]).toBeCloseTo(25);
    });
    await expect(ui.locator('#wpos-y')).toHaveText('25.00');
  });
});
