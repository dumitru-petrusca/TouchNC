import * as fs from 'fs';
import * as path from 'path';
import {expect, test} from './fixtures';

test.describe('SD card files', () => {
  test.beforeEach(async ({ui}) => {
    await ui.locator('#Program').click();
    await ui.locator('#open-gcode-file').click();
    await expect(ui.locator('#fs-dialog')).toBeVisible();
  });

  test('lists the files on the card', async ({ui, sim}) => {
    const files = fs.readdirSync(path.join(sim.files, 'sd')).filter(f => !f.startsWith('.'));
    await expect(ui.locator('#fs-count')).toHaveText(`${files.length} items`);
    await expect(ui.locator('.fsFileName', {hasText: 'Griffin Relief.nc'})).toBeVisible();
  });

  test('uploads a file', async ({ui, sim}) => {
    const chooser = ui.waitForEvent('filechooser');
    await ui.locator('#fs-upload').click();
    await (await chooser).setFiles({name: 'uploaded.nc', mimeType: 'text/plain', buffer: Buffer.from('G0 X1\nM2\n')});
    await expect(ui.locator('.fsFileName', {hasText: 'uploaded.nc'})).toBeVisible();
    expect(sim.fileExists('sd', 'uploaded.nc')).toBe(true);
  });

  test('deletes a file after confirming', async ({ui, sim}) => {
    await ui.getByTitle('Delete err-01-cutter-compensation-G41.nc').click();
    await ui.getByRole('button', {name: /^(Yes|Delete)$/}).click();
    await expect(ui.locator('.fsFileName', {hasText: 'err-01-cutter'})).toBeHidden();
    expect(sim.fileExists('sd', 'err-01-cutter-compensation-G41.nc')).toBe(false);
  });

  test('creates a folder and opens it', async ({ui, sim}) => {
    await ui.locator('#fs-newdir').click();
    const name = ui.locator('input:visible').last();
    await name.fill('jobs');
    await name.press('Enter');
    await expect(ui.locator('.fsFileName', {hasText: 'jobs'})).toBeVisible();
    expect(sim.fileExists('sd', 'jobs')).toBe(true);
    await ui.locator('.fsFileName', {hasText: 'jobs'}).click();
    await expect(ui.locator('#file-path')).toContainText('jobs');
  });

  test('search filters the list', async ({ui}) => {
    await ui.locator('#fs-search').fill('griffin');
    await expect(ui.locator('.fsFileName')).toHaveCount(1);
    await expect(ui.locator('.fsFileName')).toHaveText('Griffin Relief.nc');
  });
});
