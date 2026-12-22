import {expect, test} from './fixtures';

test.describe('alarms and homing', () => {
  test('a hard limit alarm is shown and Unlock clears it', async ({ui, sim}) => {
    await ui.locator('#Program').click();
    await sim.alarm(1);  // hard limit: FluidNC needs a reset before $X
    await expect(ui.locator('#active-state')).toHaveText('Alarm');
    await expect(ui.locator('#btn-start')).toHaveText('Unlock');

    await sim.clearCommands();
    await ui.locator('#btn-start').click();
    await sim.waitFor(s => expect(s.state).toBe('Idle'));
    await expect(ui.locator('#active-state')).toHaveText('Manual');
    const sent = await sim.commands();
    expect(sent).toContain('\x18');
    expect(sent).toContain('$X');
  });

  test('tapping the state button also unlocks', async ({ui, sim}) => {
    await sim.alarm(2);
    await expect(ui.locator('#active-state')).toHaveText('Alarm');
    await ui.locator('#active-state').click();
    await sim.waitFor(s => expect(s.state).toBe('Idle'));
  });

  test('MDI is refused in alarm', async ({ui, sim}) => {
    await sim.alarm(1);
    await expect(ui.locator('#active-state')).toHaveText('Alarm');
    await ui.locator('#manual-mdi-0').fill('G0 X10');
    await ui.locator('#manual-mdi-0').press('Enter');
    await ui.waitForTimeout(300);
    expect((await sim.state()).mpos[0]).toBe(0);
  });

  test('[F2] [R28] [R32] Homing without homing cycles alarms, like FluidNC', async ({ui, sim}) => {
    await ui.locator('.logoTile').click();
    await ui.locator('.menuItem', {hasText: 'Homing'}).first().click();
    await sim.waitFor(s => expect(s.state).toBe('Alarm'));
    await expect(ui.locator('#active-state')).toHaveText('Alarm');
    await ui.locator('#messages-toggle').click();
    await expect(ui.locator('#messages-drawer-log')).toContainText('No homing cycles defined');
  });

  test('[F2] [R28] [R32] Homing with configured cycles homes the machine', async ({ui, sim}) => {
    await sim.command('$/axes/z/homing/cycle=1');
    await sim.command('$/axes/z/homing/mpos_mm=0');
    await sim.command('$/axes/x/homing/cycle=2');
    await sim.command('$/axes/y/homing/cycle=2');
    await sim.set({mpos: [-100, -50, -20]});
    await ui.locator('.logoTile').click();
    await ui.locator('.menuItem', {hasText: 'Homing'}).first().click();
    await sim.waitFor(s => {
      expect(s.state).toBe('Idle');
      expect(s.mpos).toEqual([0, 0, 0]);
    }, 20_000);
    await expect(ui.locator('#mpos-x')).toHaveText('0.00');
  });
});
