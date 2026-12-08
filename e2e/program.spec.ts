import {Page} from '@playwright/test';
import {expect, Simulator, test} from './fixtures';

const SQUARE = `(20 mm square, 1 mm deep)
G21 G90 G94
G0 Z5
G0 X0 Y0
S10000 M3
G1 Z-1 F300
G1 X20 F600
G1 Y20
G1 X0
G1 Y0
G0 Z5
M5
M2
`;

/** Opens the SD card dialog from the Program page and loads a file. */
async function openProgram(page: Page, name: string) {
  await page.locator('#Program').click();
  await page.locator('#open-gcode-file').click();
  await page.locator('.fsFileName', {hasText: name}).click();
  await expect(page.locator('#fs-dialog')).toBeHidden();
  await expect(page.locator('#filename')).toContainText(name);
  await expect(page.locator('#btn-start')).toBeEnabled();
}

async function startProgram(page: Page) {
  await page.locator('#btn-start').click();
  // the program check may ask before running a program with problems
  const anyway = page.getByRole('button', {name: 'Yes'});
  if (await anyway.isVisible({timeout: 500}).catch(() => false)) {
    await anyway.click();
  }
}

async function slow(sim: Simulator) {
  await sim.set({speed: 1});
}

test.describe('running a program', () => {
  test('loads a file from the SD card and runs it to the end', async ({ui, sim}) => {
    sim.writeFile('sd', 'square.nc', SQUARE);
    await openProgram(ui, 'square.nc');
    await sim.clearCommands();
    await startProgram(ui);

    expect(await sim.commands()).toContain('$sd/run=/square.nc');
    await expect(ui.locator('#btn-start')).toHaveText('Pause');
    await sim.waitFor(s => {
      expect(s.job).toBeNull();
      expect(s.state).toBe('Idle');
    }, 20_000);
    await expect(ui.locator('#btn-start')).toHaveText('Run');
    await expect(ui.locator('#wpos-z')).toHaveText('5.00');
    await ui.locator('#messages-toggle').click();
    await expect(ui.locator('#messages-drawer-log')).toContainText('square.nc');
  });

  test('pauses and resumes', async ({ui, sim}) => {
    sim.writeFile('sd', 'square.nc', SQUARE);
    await slow(sim);
    await openProgram(ui, 'square.nc');
    await startProgram(ui);
    await expect(ui.locator('#btn-start')).toHaveText('Pause');

    await ui.locator('#btn-start').click();
    await sim.waitFor(s => expect(s.state).toBe('Hold'));
    await expect(ui.locator('#btn-start')).toHaveText('Resume');
    const held = (await sim.state()).mpos;
    await ui.waitForTimeout(500);
    expect((await sim.state()).mpos).toEqual(held);  // not moving while held

    await ui.locator('#btn-start').click();
    await sim.waitFor(s => expect(s.state).toBe('Run'));
    await expect(ui.locator('#btn-start')).toHaveText('Pause');
  });

  test('Stop program halts the job and keeps the position', async ({ui, sim}) => {
    sim.writeFile('sd', 'square.nc', SQUARE);
    await slow(sim);
    await openProgram(ui, 'square.nc');
    await startProgram(ui);
    await sim.waitFor(s => expect(s.state).toBe('Run'));

    await ui.locator('#dropdown-menu-button').first().click();
    await ui.locator('.menuItem', {hasText: 'Stop program'}).first().click();
    await sim.waitFor(s => {
      expect(s.job).toBeNull();
      expect(s.state).toBe('Idle');  // held before the reset, so no alarm
    });
    await expect(ui.locator('#btn-start')).toHaveText('Run');
  });

  test('controls that would disturb a running program are locked', async ({ui, sim}) => {
    sim.writeFile('sd', 'square.nc', SQUARE);
    await slow(sim);
    await openProgram(ui, 'square.nc');
    await startProgram(ui);
    await expect(ui.locator('#btn-start')).toHaveText('Pause');
    await expect(ui.locator('#zero-x')).toBeDisabled();
    await expect(ui.locator('#goto0-x')).toBeDisabled();
    await expect(ui.locator('#units')).toBeDisabled();
  });

  test('a file with an unsupported command runs on and reports the line', async ({ui, sim}) => {
    sim.writeFile('sd', 'unsupported.nc', 'G21 G90 G94\nG0 X1\nG81 X2\nG0 X3\nM2\n');
    await openProgram(ui, 'unsupported.nc');
    await startProgram(ui);
    await sim.waitFor(s => {
      expect(s.job).toBeNull();
      expect(s.mpos[0]).toBeCloseTo(3);
    });
    await ui.locator('#messages-toggle').click();
    await expect(ui.locator('#messages-drawer-log')).toContainText('Error 20');
  });
});
