import {expect, test} from './fixtures';

test.describe('connection and status', () => {
  test('[F1] [E223] [R32] [R13] the sidebar logo toggles the active tab menu and Status opens diagnostics', async ({ui, sim}) => {
    const logo = ui.locator('.logoTile');
    const menu = ui.locator('#dropdownmenu-content');
    for (const tab of ['Manual', 'Program', 'Tools', 'CAM', 'Settings', 'WiFi', 'Preferences']) {
      await ui.locator(`#${tab}`).click();
      await expect(ui.locator('#dropdown-menu-button')).toHaveCount(0);
      await expect(menu).toBeHidden();
      if (tab == 'Tools') await expect(ui.locator('#tools-tab-measure')).toBeEnabled();
      await sim.clearCommands();
      await logo.click();
      await expect(menu).toBeVisible();
      await expect(logo).toHaveAttribute('aria-expanded', 'true');
      await expect(menu.locator('#Status')).toBeVisible();
      await logo.click();
      await expect(menu).toBeHidden();
      await expect(logo).toHaveAttribute('aria-expanded', 'false');
      await expect(ui.locator('#status-dialog')).toHaveCount(0);
      expect((await sim.commands()).filter(cmd => /^(T\d|G\d|\$H|\$J=|\[ESP444\])/.test(cmd))).toEqual([]);
    }
    await logo.click();
    await ui.locator('#Manual').click();
    await expect(menu).toBeHidden();
    await logo.press('Enter');
    await expect(menu).toBeVisible();
    await menu.locator('#Status').focus();
    await ui.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(logo).toBeFocused();
    await logo.click();
    await ui.locator('#manual-mdi-0').click();
    await expect(menu).toBeHidden();
    await logo.click();
    await menu.locator('#Status').click();
    await expect(menu).toBeHidden();
    await expect(ui.locator('#status-dialog')).toBeVisible();
    await ui.locator('#status-close').click();
    await ui.locator('#CAM').click();
    await logo.click();
    await expect(menu).toBeVisible();
    await expect(ui.locator('#status-dialog')).toHaveCount(0);
    await menu.locator('#Status').click();
    await expect(ui.locator('#status-dialog')).toBeVisible();
    await expect(menu).toBeHidden();
  });

  test('connects, shows the machine state and follows status reports', async ({ui, sim}) => {
    await expect(ui.locator('#active-state')).toHaveText('Manual');  // Idle is shown as "Manual"
    await expect(ui.locator('#wpos-x')).toHaveText('0.00');

    // the position comes from the simulator's automatic status reports
    await sim.set({mpos: [12.5, -3, 4]});
    await expect(ui.locator('#wpos-x')).toHaveText('12.50');
    await expect(ui.locator('#wpos-y')).toHaveText('-3.00');
    await expect(ui.locator('#wpos-z')).toHaveText('4.00');
    await expect(ui.locator('#mpos-x')).toHaveText('12.50');
  });

  test('shows the work position relative to the active WCS', async ({ui, sim}) => {
    await sim.command('G10 L2 P1 X10 Y20 Z-5');
    await sim.set({mpos: [15, 25, 0]});
    await expect(ui.locator('#wpos-x')).toHaveText('5.00');
    await expect(ui.locator('#wpos-y')).toHaveText('5.00');
    await expect(ui.locator('#wpos-z')).toHaveText('5.00');
    await expect(ui.locator('#mpos-x')).toHaveText('15.00');
  });

  test('[U21] [R23] shows the MPG lock state for configured axes and toggles via $TL', async ({ui, sim}) => {
    // FluidNC starts MPGs unlocked; X, Y and Z all have MPGs in the bundled mill config (0b111 = 7)
    await expect(ui.locator('#lock-x')).toBeVisible();
    await expect(ui.locator('#lock-x')).toHaveClass(/\bbtnOn\b/);
    await expect(ui.locator('#lock-y')).toBeVisible();
    await expect(ui.locator('#lock-y')).toHaveClass(/\bbtnOn\b/);
    await expect(ui.locator('#lock-z')).toBeVisible();
    await expect(ui.locator('#lock-z')).toHaveClass(/\bbtnOn\b/);

    await ui.locator('#lock-x').click();
    await expect(ui.locator('#lock-x')).not.toHaveClass(/\bbtnOn\b/);
    await sim.waitFor(s => expect(s.mpg_unlocked).toBe(0b110));

    await ui.locator('#lock-x').click();
    await expect(ui.locator('#lock-x')).toHaveClass(/\bbtnOn\b/);
    await sim.waitFor(s => expect(s.mpg_unlocked).toBe(0b111));
  });

  test('[F1] [R266] [R32] a restart keeps Tools open with local Geometry until fresh reports arrive', async ({ui, sim}) => {
    await sim.command('T2 M6');
    await ui.locator('#Tools').click();
    await expect(ui.locator('#tools-measure')).toBeEnabled();
    await expect(ui.locator('#tool')).toHaveText('T2');
    await ui.locator('.logoTile').click();
    await ui.locator('.menuItem', {hasText: 'Restart'}).click();
    await ui.getByRole('button', {name: 'Yes'}).click();
    await expect(ui.locator('#Manual')).toBeDisabled();
    await expect(ui.locator('#Tools')).toBeEnabled();
    await expect(ui.locator('#tools-tab-measure')).toBeDisabled();
    await expect(ui.locator('#tool-diameter')).toBeEnabled();
    await expect(ui.locator('#tools-list .toolsTagLoaded')).toHaveCount(0);
    await expect(ui.locator('#wpos-x')).toHaveText('—');
    await expect(ui.locator('#units')).toBeDisabled();
    await expect(ui.locator('#tools-tab-measure')).toBeEnabled({timeout: 20_000});
    await expect(ui.locator('#units')).toBeEnabled();
    await expect(ui.locator('#wpos-x')).not.toHaveText('—');
  });

  test('[F1] [R220] [R4] [R32] reconnects after the controller restarts: CAM with locked machine tabs meanwhile, then back to Manual', async ({ui, sim}) => {
    await ui.locator('.logoTile').click();
    await ui.locator('.menuItem', {hasText: 'Restart'}).first().click();
    await ui.getByRole('button', {name: 'Yes'}).click();
    // no connection dialog: the machine tabs lock and the CAM tab is shown
    await expect(ui.locator('#Manual')).toBeDisabled();
    await expect(ui.locator('#Manual')).toHaveAttribute('title', 'Not connected to FluidNC');
    await expect(ui.locator('#step-open')).toBeVisible();
    await ui.locator('.logoTile').click();
    await expect(ui.locator('#dropdownmenu-content #Homing')).toBeDisabled();
    await expect(ui.locator('#dropdownmenu-content #Calculator')).toBeEnabled();
    await ui.locator('.logoTile').click();
    await expect(ui.locator('#CAM')).toBeEnabled();
    await expect.poll(() => sim.log).toContain('Simulated restart');
    // the UI comes back on its own and shows live positions again
    await expect.poll(async () => (await sim.state()).clients, {timeout: 20_000}).toBeGreaterThan(0);
    await sim.set({mpos: [7, 0, 0]});
    await expect(ui.locator('#wpos-x')).toHaveText('7.00', {timeout: 20_000});
    await expect(ui.locator('#Manual')).toBeEnabled();
    await expect(ui.locator('#active-state')).toHaveText('Manual');
  });
});
