import {expect, test} from './fixtures';

test.describe('conversational milling', () => {
  test('Face → Program uploads the G-code and opens it on the Program page', async ({ui, sim}) => {
    await ui.locator('#manual-op-face').click();
    await expect(ui.locator('#manual-preview')).toContainText('60.00 × 40.00 × 1.00 mm');
    await ui.locator('#conv-program').click();

    await expect(ui.locator('#filename')).toContainText('.nc');
    const file = (await ui.locator('#filename').innerText()).trim().replace(/^\//, '');
    expect(sim.fileExists('sd', file)).toBe(true);
    await expect(ui.locator('#btn-start')).toBeEnabled();
  });

  test('Face → Run runs the generated program', async ({ui, sim}) => {
    await ui.locator('#manual-op-face').click();
    await sim.clearCommands();
    await ui.locator('#conv-run').click();
    const yes = ui.getByRole('button', {name: 'Yes'});
    if (await yes.isVisible({timeout: 1000}).catch(() => false)) {
      await yes.click();
    }
    await expect.poll(async () => (await sim.commands()).some(c => c.toLowerCase().startsWith('$sd/run='))).toBe(true);
    await sim.waitFor(s => expect(s.job).not.toBeNull(), 5_000);
    await sim.waitFor(s => {
      expect(s.job).toBeNull();
      expect(s.state).toBe('Idle');
    }, 30_000);
    // a face cut leaves the machine above the stock with the spindle off
    const end = await sim.state();
    expect(end.wpos[2]).toBeGreaterThan(0);
    expect(end.modal.spindle).toBe('M5');
  });

  test('changing a dimension updates the preview', async ({ui}) => {
    await ui.locator('#manual-op-face').click();
    await ui.locator('#conv-param-width').click();
    const pad = ui.locator('.numpad');
    await pad.getByRole('button', {name: 'C', exact: true}).click();
    for (const ch of '80') {
      await pad.getByRole('button', {name: ch, exact: true}).click();
    }
    await pad.getByRole('button', {name: /^(Set|OK|Done)$/}).click();
    await expect(ui.locator('#manual-preview')).toContainText('80.00 × 40.00');
  });
});
