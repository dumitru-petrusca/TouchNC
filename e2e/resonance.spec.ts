import {expect, test} from './fixtures';
import type {Page} from '@playwright/test';

/** Types a value into a field's numpad: the preloaded value is replaced, Enter commits `Set`. */
async function enter(ui: Page, id: string, value: string) {
  await ui.locator(`#${id}`).click();
  for (const ch of value) await ui.keyboard.press(ch);
  await ui.keyboard.press('Enter');
  await expect(ui.locator(`#${id}`)).toContainText(value);
}

test.describe('resonance test', () => {
  test('[F7] [R383] [R387] [R389] [R390] [R394] [R397] sweep X by ear, rate a rough feed, refine and stop', async ({ui, sim}) => {
    await sim.set({speed: 1});
    await sim.command('G53 G0 X-100');
    await sim.waitFor(s => {
      expect(s.state).toBe('Idle');
      expect(s.mpos[0]).toBeCloseTo(-100, 3);
    });

    await ui.locator('.logoTile').click();
    await ui.locator('[id="Resonance test"]').click();
    await expect(ui.locator('#resonance-dialog')).toBeVisible();
    await expect(ui.locator('#res-start')).toBeEnabled();
    await expect(ui.locator('#res-feed-max')).toContainText('1500 mm/min');  // the X max rate

    await enter(ui, 'res-feed-min', '1000');
    await enter(ui, 'res-feed-max', '1100');
    await enter(ui, 'res-time', '1');
    await sim.clearCommands();
    await ui.locator('#res-start').click();
    await expect(ui.locator('#res-feed')).toHaveText('1000 mm/min');
    await expect(ui.locator('#res-hz')).toHaveText('8333 Hz');
    await ui.locator('#res-rate-6').click();
    await expect(ui.locator('#res-rating')).toHaveText('Rating 6');

    // levels 1000, 1050, 1100: the results list the rated first level with its figures
    await expect(ui.locator('#res-bands')).toContainText('1000 mm/min (8333 Hz)', {timeout: 30_000});
    await expect(ui.locator('#res-band-stats-1')).toContainText('peak 1000 mm/min (8333 Hz), rating 6/10');
    const jogs = (await sim.commands()).filter(c => c.startsWith('$J='));
    expect(jogs[0]).toBe('$J=G53 G21 F1000 X-100.000');
    expect(jogs).toContain('$J=G53 G21 F1000 X-91.667');
    expect(jogs).toContain('$J=G53 G21 F1100 X-100.000');
    await sim.waitFor(s => {
      expect(s.state).toBe('Idle');
      expect(s.mpos[0]).toBeCloseTo(-100, 3);
    });

    // Refine sweeps 1000 … 1050 at 1 %; Stop cancels the jog and ends it
    await ui.locator('#res-refine-1').click();
    await expect(ui.locator('#res-feed')).toHaveText('1000 mm/min');
    await ui.locator('#res-stop').click();
    await expect(ui.locator('#res-bands')).toContainText('not confirmed');
    expect(await sim.commands()).toContain('\x85');
    await sim.waitFor(s => expect(s.state).toBe('Idle'));

    await ui.locator('#res-close').click();
    await expect(ui.locator('#resonance-dialog')).toBeHidden();
  });

  test('[R398] [E419] [R337] the setup view shows the handwheel feed while X is turned', async ({ui, sim}) => {
    await ui.locator('.logoTile').click();
    await ui.locator('[id="Resonance test"]').click();
    await expect(ui.locator('#res-start')).toBeEnabled();
    await expect(ui.locator('#res-hw-feed')).toHaveText('\u2014');
    const click = () => fetch(`${sim.url}/__sim/api/mpg`, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({axis: 'X', clicks: 1, multiplier: 100}),
    });
    // keep turning until a report carries the feed: 0.1 mm per click
    await expect.poll(async () => {
      await click();
      return ui.locator('#res-hw-feed').textContent();
    }, {timeout: 5_000}).toMatch(/^\d+(\.\d{1,2})? mm\/min$/);
    await expect(ui.locator('#res-hw-hz')).toHaveText(/^\d+ Hz$/);
    await expect(ui.locator('#res-hw-feed')).toHaveText('\u2014', {timeout: 5_000});  // decays once the wheel stops
  });
});
