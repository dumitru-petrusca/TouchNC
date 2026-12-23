import {expect, test} from './fixtures';

async function enableJogBar(ui: import('@playwright/test').Page) {
  await ui.locator('#Preferences').click();
  const toggle = ui.locator('button[id="Show Jog Bar"]');
  const state = toggle.locator('.settingsToggleState');
  if (await state.textContent() !== 'On') {
    await toggle.click();
    await expect(state).toHaveText('On');
  }
  await ui.locator('#Manual').click();
}

test.describe('keyboard jogging', () => {
  test('[R24] [R78] jog bar is hidden by default; enabling Show Jog Bar reveals it and Step mode moves 0.01 mm', async ({ui, sim}) => {
    await expect(ui.locator('#step')).toBeHidden();
    await enableJogBar(ui);
    await expect(ui.locator('#step')).toBeVisible();
    await ui.locator('#step').click();
    await ui.locator('body').click({position: {x: 700, y: 740}});  // focus the page, not an input

    await ui.keyboard.press('ArrowLeft');  // X+
    await ui.keyboard.press('ArrowLeft');
    await ui.keyboard.press('ArrowUp');    // Y-
    await sim.waitFor(s => {
      expect(s.state).toBe('Idle');
      expect(s.mpos[0]).toBeCloseTo(0.02, 5);
      expect(s.mpos[1]).toBeCloseTo(-0.01, 5);
    });
    // in order: each line waits for the previous one's ok (bug 15)
    expect((await sim.commands()).filter(c => c.startsWith('$J='))).toEqual([
      '$J=G91 F100.00 X+0.01', '$J=G91 F100.00 X+0.01', '$J=G91 F100.00 Y-0.01']);
  });

  test('holding a key jogs continuously and releasing it stops', async ({ui, sim}) => {
    await sim.set({speed: 1});
    await enableJogBar(ui);
    await ui.locator('button[title="Feed 25%"]').click();
    await ui.locator('body').click({position: {x: 700, y: 740}});

    await ui.keyboard.down('PageUp');  // Z+
    await sim.waitFor(s => expect(s.state).toBe('Jog'));
    await ui.waitForTimeout(500);
    await ui.keyboard.up('PageUp');
    await sim.waitFor(s => expect(s.state).toBe('Idle'));

    const z = (await sim.state()).mpos[2];
    expect(z).toBeGreaterThan(0.5);    // 25% of 1500 mm/min for ~0.5 s
    expect(z).toBeLessThan(20);        // and not the full 1000 mm jog
    const jogs = await sim.commands();
    expect(jogs).toContain('$J=G91 F375.00 Z+1000');
    expect(jogs).toContain('\x85');    // jog cancel
  });

  test('jogging is refused while a program runs', async ({ui, sim}) => {
    await sim.set({speed: 1});
    sim.writeFile('sd', 'slow.nc', 'G21 G90 G94\nG1 X50 F300\nM2\n');
    await sim.command('$SD/Run=/slow.nc');
    await sim.waitFor(s => expect(s.state).toBe('Run'));
    await expect(ui.locator('#active-state')).toContainText('mm/min');
    await ui.locator('body').click({position: {x: 700, y: 740}});
    await sim.clearCommands();
    await ui.keyboard.press('ArrowUp');
    await ui.waitForTimeout(300);
    expect((await sim.commands()).filter(c => c.startsWith('$J='))).toEqual([]);
  });
});
