import * as fs from 'fs';
import * as path from 'path';
import {expect, reloadUI, test} from './fixtures';

test.describe('settings', () => {
  test('Machine Settings shows config.yaml and saves a change back to it', async ({ui, sim}) => {
    await ui.locator('#Settings').click();
    const name = ui.locator('input[id="/name"]');
    await expect(name).toHaveValue('Demo');
    await expect(ui.locator('input[id="/board"]')).toHaveValue('ESP32v4');

    await name.fill('E2E Mill');
    await name.press('Enter');
    await ui.locator('#machineSettings-save').click();
    // "Settings saved. Restart FluidNC?": not now
    await ui.getByRole('button', {name: 'No', exact: true}).click({timeout: 10_000});

    const config = path.join(sim.files, 'mill', 'localfs', 'config.yaml');
    await expect.poll(() => fs.readFileSync(config, 'utf-8')).toMatch(/^name: E2E Mill$/m);
    // the rest of the file survived the round trip unchanged (comments and quotes included)
    const original = fs.readFileSync(path.join(process.cwd(), 'test_files', 'mill', 'localfs', 'config.yaml'), 'utf-8');
    expect(fs.readFileSync(config, 'utf-8')).toBe(original.replace(/^name: .*$/m, 'name: E2E Mill'));
  });

  test('Preferences are stored on the controller and survive a reload', async ({ui, sim}) => {
    await ui.locator('#Preferences').click();
    const theme = ui.locator('select[id="Theme"]');
    await expect(theme.locator('option:checked')).toHaveText('Dark');
    await theme.selectOption({label: 'Light'});

    const prefs = path.join(sim.files, 'mill', 'localfs', 'touchnc.json');
    // the simulator may be halfway through writing the file: treat unreadable JSON as "not yet"
    const savedTheme = () => {
      try {
        return JSON.parse(fs.readFileSync(prefs, 'utf-8')).Theme;
      } catch {
        return undefined;
      }
    };
    await expect.poll(savedTheme).toBe('Light');

    await reloadUI(ui);
    await ui.locator('#Preferences').click();
    await expect(ui.locator('select[id="Theme"] option:checked')).toHaveText('Light');
  });
});
