import {expect, test} from './fixtures';

test('[F1] [E221] [R266] offline Tools edits survive reload and synchronize without selecting a tool', async ({ui, sim}) => {
  await ui.locator('#Tools').click();
  await expect(ui.locator('#tools-tab-measure')).toBeEnabled();
  await expect.poll(() => ui.evaluate(() => JSON.parse(localStorage.getItem('touchnc.tools.cache') || '{}').source)).toBe(sim.url);
  // Simulator T3 already has an offset. Keep its numeric value but never trust it after editing.
  await expect(ui.locator('#tools-list .toolsLength').nth(2)).toHaveText('+4.20');
  let offline = true;
  await ui.route('**/command?*', route => offline ? route.abort() : route.continue());
  await ui.reload();
  await expect(ui.locator('#Manual')).toBeDisabled();
  await sim.clearCommands();
  await ui.locator('#Tools').click();
  await expect(ui.locator('#tools-tab-measure')).toBeDisabled();
  const row = ui.locator('#tools-list .toolsRow').nth(2);
  await row.click();
  await ui.locator('#tool-type').selectOption('FLAT');
  await ui.locator('#tool-diameter').click();
  const pad = ui.locator('.numpad');
  for (const name of ['C', '6', 'Set']) await pad.getByRole('button', {name, exact: true}).click();
  await ui.locator('#tool-holder').selectOption('er32');
  await expect(row).toContainText('Ø6');
  await ui.reload();
  await ui.locator('#Tools').click();
  await row.click();
  await expect(ui.locator('#tool-holder')).toHaveValue('er32');
  expect(await sim.commands()).toEqual([]);
  offline = false;
  await expect(ui.locator('#Manual')).toBeEnabled({timeout: 15000});
  await expect.poll(() => ui.evaluate(() => localStorage.getItem('touchnc.tools.draft'))).toBeNull();
  await expect(row).toContainText('Ø6');
  const commands = await sim.commands();
  expect(commands.filter(c => c.startsWith('$T3='))).toEqual(['$T3=6mm flat 3FL,4.2']); // picking FLAT fills 3 flutes ([R292])
  await expect(row.locator('.toolsLength')).toHaveText('—');
  await expect(ui.locator('#tools-list .toolsLength').nth(1)).toHaveText('-12.50');
  expect(commands.some(c => /^(T\d|G38|G10|\$J=)/.test(c))).toBe(false);
});

test('[F1] [F4] [E222] [R266] T1 holder edit invalidates dependent measured offsets after reconnect', async ({ui, sim}) => {
  await sim.command('$T1=reference,0');
  await sim.command('$T2=ball,2.5');
  await sim.command('T1 M6');
  await ui.locator('#Tools').click();
  const length = (i: number) => ui.locator('#tools-list .toolsLength').nth(i - 1);
  await expect(length(2)).toHaveText('+2.50');
  await ui.locator('#tools-measure').click();
  await expect(length(1)).toHaveText('0.00', {timeout: 20000});
  await sim.waitFor(s => expect(s.state).toBe('Idle'));
  let offline = true;
  await ui.route('**/command?*', route => offline ? route.abort() : route.continue());
  await ui.reload();
  await ui.locator('#Tools').click();
  await ui.locator('#tool-holder').selectOption('er32');
  await expect(length(1)).toHaveText('—');
  await expect(length(2)).toHaveText('—');
  offline = false;
  await expect(ui.locator('#tools-tab-measure')).toBeEnabled({timeout: 15000});
  await expect.poll(() => ui.evaluate(() => localStorage.getItem('touchnc.tools.draft'))).toBeNull();
  await expect(length(2)).toHaveText('—');
  await ui.locator('#tools-list .toolsRow').nth(1).click();
  await expect(ui.locator('#tool')).toHaveText('T2');
  await expect(ui.locator('#tools-measure')).toBeDisabled();
  await expect(ui.locator('#tools-measure')).toHaveText('Measure T1 first');
  await ui.locator('#messages-toggle').click();
  await expect(ui.locator('#messages-drawer-log')).toContainText('Remeasure: T1, T2, T3.');
  await expect(length(3)).toHaveText('—');
});
