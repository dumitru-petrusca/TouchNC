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

  test('[F3] [E11] [R31] [R32] Stop program halts the job and keeps the position', async ({ui, sim}) => {
    sim.writeFile('sd', 'square.nc', SQUARE);
    await slow(sim);
    await openProgram(ui, 'square.nc');
    await startProgram(ui);
    await sim.waitFor(s => expect(s.state).toBe('Run'));

    await ui.locator('.logoTile').click();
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
    // Units stays enabled on Program tab as a UI-only display toggle (never sends G20 mid-run)
    await expect(ui.locator('#units')).toBeEnabled();
    await sim.clearCommands();
    await ui.locator('#units').click();
    await expect(ui.locator('#units')).toHaveText('in');
    expect(await sim.commands()).not.toContain('G20');
    await ui.locator('#units').click();
    await expect(ui.locator('#units')).toHaveText('mm');
    // Switch to Manual while running: manual DRO and mode buttons stay locked
    await ui.locator('#Manual').click();
    await expect(ui.locator('#wpos-x')).toBeDisabled();
    await expect(ui.locator('#wpos-y')).toBeDisabled();
    await expect(ui.locator('#distance')).toBeDisabled();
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

  test('[F3] [U71] [R156] [R157] [E89] [E91] [I1] live simulation playback bar plays, skips ops, resets, and locks controls on Run', async ({ui, sim}) => {
    const multiOp = `(STOCK L=60 W=30 H=15)
G21 G90 G94
(TOOL T1 TYPE=FLAT D=6)
S10000 M3
(OP Rough)
G0 Z5
G0 X10 Y10
G1 Z-2 F300
G1 X40 Y10 F600
G0 Z5
(OP Finish)
G0 X10 Y20
G1 Z-3 F300
G1 X40 Y20 F600
G0 Z5
M5
M30
`;
    sim.writeFile('sd', 'two_ops.nc', multiOp);
    await slow(sim);
    await openProgram(ui, 'two_ops.nc');

    const bar = ui.locator('#sim-bar');
    const controls = ui.locator('#sim-controls');
    await expect(bar).toBeVisible();
    await expect(controls).toBeVisible();
    await expect(ui.locator('#sim-info')).toContainText('1/2 Rough');
    await expect(ui.locator('#sim-speed')).toHaveText('10\u00d7');
    await expect(ui.locator('#sim-reset')).toBeDisabled();

    // Speed cycling
    await ui.locator('#sim-speed').click();
    await expect(ui.locator('#sim-speed')).toHaveText('25\u00d7');

    // Skip Next Op carves Op 1 and jumps to Op 2
    await ui.locator('#sim-next-op').click();
    await expect(ui.locator('#sim-info')).toContainText('2/2 Finish');
    await expect(ui.locator('#sim-reset')).toBeEnabled();

    // Skip Prev Op returns to Op 1
    await ui.locator('#sim-prev-op').click();
    await expect(ui.locator('#sim-info')).toContainText('1/2 Rough');

    // Play & Done (Reset)
    await ui.locator('#sim-play').click();
    await expect(ui.locator('#sim-play')).toHaveAttribute('title', 'Pause simulation');
    await ui.locator('#sim-reset').click();
    await expect(ui.locator('#sim-reset')).toBeDisabled();
    await expect(ui.locator('#sim-play')).toHaveAttribute('title', 'Play simulation');

    // Wait for cutting loads to be ready ([R167])
    await expect(ui.locator('#load-hot-spots')).toBeVisible();

    // Starting the machine stops dry-run playback, hides #sim-controls, and keeps #load-chart read-only ([R157], [E91])
    await ui.locator('#sim-play').click();
    await startProgram(ui);
    await expect(ui.locator('#btn-start')).toHaveText('Pause');
    await expect(controls).toBeHidden();
    await expect(bar).toBeVisible();
    await expect(ui.locator('#load-chart')).toBeVisible();
    await expect(ui.locator('#load-chart-canvas')).toHaveCSS('pointer-events', 'none');

    // Returning to Idle restores #sim-controls and interactive #load-chart ([E91])
    await sim.set({speed: 100});
    await sim.waitFor(s => {
      expect(s.job).toBeNull();
      expect(s.state).toBe('Idle');
    }, 20_000);
    await expect(controls).toBeVisible();
    await expect(ui.locator('#sim-reset')).toBeDisabled();
    await expect(ui.locator('#load-chart-canvas')).not.toHaveCSS('pointer-events', 'none');
  });
});
