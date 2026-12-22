import * as fs from 'fs';
import * as path from 'path';
import {fileURLToPath} from 'url';
import {expect, reloadUI, test} from './fixtures';

const cube = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/step/testdata/cube-10x10.stp'));

test('[F6] [E224] [E225] [R267] move a job between simulator SD folders, preserve edits, and reopen the destination', async ({ui, sim}) => {
  const root = path.join(sim.files, 'sd');
  const dest = path.join(root, 'New folder');
  fs.mkdirSync(dest);
  sim.writeFile('sd', 'part.stp', cube.toString('utf8'));
  await ui.locator('#CAM').click();
  await expect(ui.locator('#step-move')).toBeDisabled();
  await expect(ui.locator('#step-open-menu')).toBeHidden();
  await ui.locator('#step-open').click();
  await expect(ui.locator('#step-open-menu')).toBeVisible();
  await ui.keyboard.press('Escape');
  await expect(ui.locator('#step-open-menu')).toBeHidden();
  await expect(ui.locator('#step-open')).toBeFocused();
  const open = async () => {
    await ui.locator('#step-open').click();
    await expect(ui.locator('#step-open-menu button:visible')).toHaveText(['Dropbox', 'SD Card', 'Local', 'Clear']);
    await ui.locator('#step-open-sd').click();
    await ui.locator('#fs-dialog .fsFileName', {hasText: 'part.stp'}).click();
    await expect(ui.locator('#step-move')).toBeEnabled({timeout: 20000});
  };
  const setUpAxis = async (axis: string) => {
    await ui.locator('#cam-setup-summary').click();
    await ui.locator(`#cam-setup-pane [data-up-axis="${axis}"]`).click();
    await ui.locator('#cam-setup-dialog-close').click();
  };
  await open();
  await setUpAxis('+X');
  await ui.locator('#step-open').click();
  await ui.locator('#step-clear').click();
  await expect.poll(() => sim.fileExists('sd', 'part.touchnc')).toBe(true);
  await open();
  await setUpAxis('+Y'); // unsaved orientation edit, not yet on SD
  const move = async () => {
    await ui.locator('#step-move').click();
    await expect(ui.locator('#step-move-menu button')).toHaveText(['Dropbox', 'SD Card', 'Local']);
    await expect(ui.locator('#step-move-local')).toBeDisabled();
    await ui.locator('#step-move-sd').click();
    await ui.locator('#fs-dialog .fsFileName', {hasText: 'New folder'}).click();
    await ui.locator('#fs-move-here').click();
    await expect(ui.locator('#step-move')).toBeEnabled();
  };
  const target = path.join(dest, 'part.touchnc');
  fs.writeFileSync(target, 'unrelated');
  await move();
  expect(fs.readFileSync(target, 'utf8')).toBe('unrelated');
  expect(sim.fileExists('sd', 'part.stp')).toBe(true);
  expect(sim.fileExists('sd', 'part.touchnc')).toBe(true);
  fs.unlinkSync(target);
  await move();
  await expect(ui.locator('#step-info')).toContainText('SD: /New folder/part.stp');
  expect(fs.readFileSync(path.join(dest, 'part.stp')).equals(cube)).toBe(true);
  expect(JSON.parse(fs.readFileSync(target, 'utf8')).plan.setups[0].up).toEqual({kind: 'axis', axis: '+Y'});
  expect(sim.fileExists('sd', 'part.stp')).toBe(false);
  expect(sim.fileExists('sd', 'part.touchnc')).toBe(false);
  await reloadUI(ui);
  await ui.locator('#CAM').click();
  await expect(ui.locator('#step-info')).toContainText('SD: /New folder/part.stp', {timeout: 20000});
  await expect(ui.locator('#cam-setup-summary')).toHaveAttribute('title', /\+Y/);
  await setUpAxis('-Z');
  await ui.locator('#step-open').click();
  await ui.locator('#step-clear').click();
  await expect.poll(() => fs.existsSync(target) && JSON.parse(fs.readFileSync(target, 'utf8')).plan.setups[0].up?.axis).toBe('-Z');
  expect(sim.fileExists('sd', 'part.touchnc')).toBe(false);
});
