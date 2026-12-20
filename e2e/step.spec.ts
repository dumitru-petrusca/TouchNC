import * as fs from 'fs';
import * as path from 'path';
import {fileURLToPath} from 'url';
import {PREFERENCES, expect, reloadUI, test} from './fixtures';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CUBE_STP = path.join(ROOT, 'src', 'step', 'testdata', 'cube-10x10.stp');
const ROUNDED_STEP = path.join(ROOT, 'src', 'step', 'testdata', 'rounded-cube.step');

test.describe('CAM tab (STEP 3D viewer & AI assistant)', () => {
  test('[E35] [R66] [R96] [R97] [N1] loads OpenCascade lazily and renders a local STEP file', async ({ui}) => {
    const occtRequests: string[] = [];
    ui.on('request', req => {
      if (req.url().includes('/occt/')) {
        occtRequests.push(req.url());
      }
    });

    // Switching to CAM shows empty prompt without downloading OpenCascade yet ([N1], [R99]); the tab
    // has no nav bar or DRO, only the file bar ([R96]).
    await ui.locator('#CAM').click();
    await expect(ui.locator('#cam-file-bar')).toBeVisible();
    await expect(ui.locator('#wpos-x')).toHaveCount(0);
    await expect(ui.locator('#active-state')).toHaveCount(0);
    await expect(ui.locator('#step-empty')).toBeVisible();
    await expect(ui.locator('#step-clear')).toBeDisabled();
    expect(occtRequests).toHaveLength(0);

    // Selecting a local STEP file lazily fetches /occt/ assets and parses in a Web Worker ([E35], [R96]).
    await ui.locator('#step-file-input').setInputFiles(CUBE_STP);
    await expect(ui.locator('#step-info')).toContainText('10.00 × 10.00 × 10.00 mm', {timeout: 20_000});
    await expect(ui.locator('#step-info')).toContainText('1 part · 6 faces');
    await expect(ui.locator('#step-empty')).toBeHidden();
    await expect(ui.locator('#step-clear')).toBeEnabled();
    expect(occtRequests.some(u => u.endsWith('/occt/occt-import-js.wasm'))).toBe(true);

    // Camera presets and Clear button work cleanly ([R97]).
    await ui.locator('#step-view-top').click();
    await ui.locator('#step-view-iso').click();
    await ui.locator('#step-clear').click();
    await expect(ui.locator('#step-empty')).toBeVisible();
    await expect(ui.locator('#step-clear')).toBeDisabled();
  });

  test('[E37] [R74] [R96] [R98] [R99] opens a filtered STEP file from SD card and inspects a tapped face', async ({ui, sim}) => {
    sim.writeFile('sd', 'bracket.stp', fs.readFileSync(CUBE_STP, 'utf8'));

    await ui.locator('#CAM').click();
    await ui.locator('#cam-tab-inspect').click();
    await ui.locator('#step-open-sd').click();
    await expect(ui.locator('#fs-modal')).toBeVisible();
    await expect(ui.locator('.fsFileName', {hasText: 'bracket.stp'})).toBeVisible();
    await expect(ui.locator('.fsFileName', {hasText: 'Portafilter.txt'})).toHaveCount(0);

    await ui.locator('.fsFileName', {hasText: 'bracket.stp'}).click();
    await expect(ui.locator('#step-info')).toContainText('SD: /bracket.stp', {timeout: 20_000});
    await expect(ui.locator('#step-info')).toContainText('10.00 × 10.00 × 10.00 mm');

    // Tapping inside a side face of the fitted 3D canvas picks it ([E37], [R98]); the centre of the
    // iso view is the cube's near vertical edge, which would select that edge instead ([R103]).
    const canvas = ui.locator('#step-preview-3d canvas[data-engine]');
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    await ui.mouse.click(box!.x + box!.width / 2 - 0.15 * box!.height, box!.y + box!.height / 2);
    await expect(ui.locator('#step-face-info')).toContainText(/Face #[1-6]/);
    await expect(ui.locator('#step-face-info')).toContainText('Planar');
    await expect(ui.locator('#step-face-info')).toContainText('100.00 mm²');
  });

  test('[E38] [E39] [R100] [R101] [R102] [I8] configures Gemini key in Preferences and uses CAM agent tools to select faces and edges', async ({ui, sim}) => {
    await ui.locator('#CAM').click();
    await expect(ui.locator('#cam-no-key')).toBeVisible();
    await ui.locator('#cam-open-prefs').click();

    // Masked Gemini API key input in Preferences > AI ([U67], [R78], [R79]).
    const keyInput = ui.locator('input[id="Gemini API Key"]');
    await expect(keyInput).toHaveAttribute('type', 'password');
    await keyInput.fill('AIzaE2ETestKey');
    await keyInput.press('Tab');

    // Verify saved to touchnc.json
    const prefsPath = path.join(sim.files, 'mill', 'localfs', 'touchnc.json');
    await expect.poll(() => {
      try {
        return JSON.parse(fs.readFileSync(prefsPath, 'utf8'))['Gemini API Key'];
      } catch {
        return '';
      }
    }).toBe('AIzaE2ETestKey');

    // Return to CAM tab and load rounded-cube.step
    await ui.locator('#CAM').click();
    await expect(ui.locator('#cam-chat-active')).toBeVisible();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});

    // Intercept Gemini Interactions API to exercise the full multi-step tool loop
    let step = 0;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      const req = route.request();
      expect(req.headers()['x-goog-api-key']).toBe('AIzaE2ETestKey');
      step++;
      if (step == 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'e2e_int_1',
            status: 'requires_action',
            steps: [
              {type: 'function_call', id: 'fc_a', name: 'list_faces', arguments: {surfaceType: 'cylindrical'}},
              {type: 'function_call', id: 'fc_b', name: 'list_edges', arguments: {kind: 'circular'}},
            ],
          }),
        });
      } else if (step == 2) {
        const body = JSON.parse(req.postData() ?? '{}');
        const facesRes = JSON.parse(body.input[0].result[0].text);
        const edgesRes = JSON.parse(body.input[1].result[0].text);
        const filletId = facesRes.faces[0].id;
        const arcIds = edgesRes.edges.map((e: any) => e.id);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'e2e_int_2',
            status: 'requires_action',
            steps: [
              {type: 'function_call', id: 'fc_c', name: 'select_faces', arguments: {faceIds: [filletId]}},
              {type: 'function_call', id: 'fc_d', name: 'select_edges', arguments: {edgeIds: arcIds}},
            ],
          }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'e2e_int_3',
            status: 'completed',
            steps: [{
              type: 'model_output',
              content: [{type: 'text', text: 'Selected **Face #3** (R = 5.00 mm fillet) and its **2 circular edges**.'}],
            }],
          }),
        });
      }
    });

    // Typing arrow keys in chat textarea must NOT jog the CNC machine ([I8], [R102]).
    await sim.clearCommands();
    const input = ui.locator('#cam-chat-input');
    await input.click();
    await input.fill('Select the fillet face and curved edges');
    await ui.keyboard.press('ArrowLeft');
    await ui.waitForTimeout(150);
    expect((await sim.commands()).some(c => c.startsWith('$J='))).toBe(false);

    await ui.locator('#cam-chat-send').click();
    await expect(ui.locator('#cam-agent-status')).toContainText('R = 5.00 mm fillet', {timeout: 10_000});
    await expect(ui.locator('#cam-selection-bar')).toContainText('Face #3');
    await expect(ui.locator('#cam-selection-bar')).toContainText('2 edges');
  });

  test('[E41] [E57] [R103] hovering an edge highlights it, clicking selects it, and double-click or Contour selects the whole loop', async ({ui}) => {
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles(CUBE_STP);
    await expect(ui.locator('#step-info')).toContainText('6 faces', {timeout: 20_000});
    await ui.locator('#step-view-top').click();

    // Top view: the cube spans 10 / (2 * 5 * 1.15) of the canvas height around its centre, so the
    // right outline of the top face (x = +5) is 0.4348 * height right of the centre.
    const box = (await ui.locator('#step-preview-3d canvas[data-engine]').boundingBox())!;
    const x = box.x + box.width / 2 + 0.4348 * box.height - 2;
    const y = box.y + box.height / 2;
    await ui.mouse.move(x, y);
    await expect(ui.locator('#step-hover')).toHaveText('Edge #10 · Straight · 10.00 mm');

    await ui.mouse.click(x, y);
    await ui.locator('#cam-tab-inspect').click();
    await expect(ui.locator('#step-face-info')).toContainText('Edge #10');

    // Back on the setup tab, the dock's selection bar offers Contour -> selects all 4 top edges
    await ui.locator('#cam-tab-setup-1').click();
    await expect(ui.locator('#cam-selection-bar')).toContainText('Edge #10');
    await ui.locator('#cam-select-contour').click();
    await expect(ui.locator('#cam-selection-bar')).toContainText('4 edges');

    // Clear selection, then double-click the same edge directly -> selects all 4 top edges
    await ui.locator('#cam-selection-bar button[title="Clear selection"]').click();
    await expect(ui.locator('#cam-selection-bar')).toBeHidden();
    await ui.mouse.dblclick(x, y);
    await expect(ui.locator('#cam-selection-bar')).toContainText('4 edges');

    await ui.mouse.move(box.x + 5, box.y + box.height - 5);
    await expect(ui.locator('#step-hover')).toBeHidden();
  });

  test('[E42] [E43] [R104] [R105] the agent reads the tool table and adds a tool after Apply', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await expect(ui.locator('#cam-chat-active')).toBeVisible();

    let step = 0;
    let table: any;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      const body = JSON.parse(route.request().postData() ?? '{}');
      let steps;
      if (step == 1) {
        steps = [{type: 'function_call', id: 'r1', name: 'get_tool_table', arguments: {}}];
      } else if (step == 2) {
        table = JSON.parse(body.input[0].result[0].text);
        steps = [{type: 'function_call', id: 'w1', name: 'add_tool', arguments: {name: '6mm ball 2FL'}}];
      } else {
        steps = [{type: 'model_output', content: [{type: 'text', text: `Result: ${body.input[0].result[0].text}`}]}];
      }
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `e${step}`, steps})});
    });

    await sim.clearCommands();
    await ui.locator('#cam-chat-input').fill('Add a 6 mm ball end mill to the tool table');
    await ui.locator('#cam-chat-send').click();

    // the simulator starts with T1-T3 named: the lowest empty slot is T4
    const card = ui.locator('.camWriteCard');
    await expect(card).toContainText('Add T4: 6mm ball 2FL', {timeout: 10_000});
    expect(table.slots[0]).toMatchObject({number: 1, name: 'Reference endmill', type: 'FLAT'});
    expect(table.slots[1]).toMatchObject({number: 2, name: '3mm drill', diameterMm: 3, type: 'DRILL'});
    expect(table.emptySlots[0]).toBe(4);
    expect((await sim.commands()).some(c => c.startsWith('$T4='))).toBe(false);  // nothing written before Apply

    await card.locator('.camCardApply').click();
    await expect(card).toContainText('Applied');
    await expect(ui.locator('#cam-agent-status')).toContainText('"status":"applied"');
    expect(await sim.commands()).toContain('$T4=6mm ball 2FL,0');
  });

  test('[E45] [E44] [E46] [R108] [R107] the agent writes a machining plan shown in the setup tab', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('faces', {timeout: 20_000});
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(0);

    let step = 0;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      const body = JSON.parse(route.request().postData() ?? '{}');
      const steps = step == 1
          ? [{type: 'function_call', id: 'p1', name: 'set_plan', arguments: {
            name: 'Rounded cube', material: '6061 aluminium',
            operations: [
              {type: 'face', name: 'Facing', faceIds: [6], toolNumber: 1, depthMm: 1, stepoverPercent: 60},
              {type: 'drill', name: 'Spot holes', faceIds: [3], toolNumber: 2},
              {type: 'fillet', name: 'Fillet R5', faceIds: [3], edgeIds: [8, 9], toolDescription: '6mm ball 2FL'},
            ]}}]
          : [{type: 'model_output', content: [{type: 'text', text: `Result: ${body.input[0].result[0].text.slice(0, 40)}`}]}];
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `p${step}`, steps})});
    });

    await ui.locator('#cam-chat-input').fill('Create a machining plan for this part');
    await ui.locator('#cam-chat-send').click();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(3, {timeout: 10_000});
    await expect(ui.locator('#cam-agent-status')).toContainText('Result:');

    // no tools-required box: each card shows its own tool
    await expect(ui.locator('#cam-plan-tools')).toHaveCount(0);
    const pane = ui.locator('#cam-plan-pane');
    await expect(pane).toContainText('T1 · Reference endmill');
    await expect(pane).toContainText('T2 · 3mm drill');
    await expect(pane).toContainText('New · 6mm ball 2FL');
    const cards = ui.locator('.camPlanOp');
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toContainText('Facing');
    await expect(cards.nth(0)).toContainText('Stepover60%');
    await expect(cards.nth(0)).not.toContainText('Face #');

    await cards.nth(2).click();
    await expect(ui.locator('#cam-selection-bar')).toContainText('Face #3');
    await expect(ui.locator('#cam-selection-bar')).toContainText('2 edges');

    await ui.locator('#step-clear').click();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(0);
  });

  test('[E47] [E49] [E50] [E51] [E142] [R109] [R110] [R111] [R112] [R113] [R114] [R192] [R195] setup tabs, the Stock dialog and the agent configure stock, orientation and work origin', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});

    await expect(ui.locator('#cam-tab-setup-1')).toHaveText('Setup 1');
    await expect(ui.locator('#cam-setup-summary')).toContainText('+Z · centre, stock top');
    await ui.locator('#step-stock').click();
    await expect(ui.locator('#cam-stock-dialog')).toBeVisible();
    await expect(ui.locator('#cam-setup-stock')).toContainText('10.00 × 10.00 × 10.00 mm');
    await expect(ui.locator('#cam-setup-zero')).toHaveCount(0);

    await ui.locator('#cam-stock-cylinder').click();
    await expect(ui.locator('#cam-setup-stock')).toContainText('Ø14.14 × 10.00 mm');

    await ui.locator('#cam-stock-tube').click();
    await expect(ui.locator('#cam-setup-stock')).toContainText('OD Ø14.14 / ID Ø7.07 × 10.00 mm');
    await ui.locator('#cam-stock-fixed').click();
    await expect(ui.locator('#cam-stock-inner-diameter')).toBeVisible();
    await ui.locator('#cam-stock-auto').click();
    await ui.locator('#cam-stock-box').click();
    await ui.locator('#cam-stock-dialog-close').click();
    await expect(ui.locator('#cam-stock-dialog')).toHaveCount(0);

    let step = 0;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      let steps;
      if (step == 1) {
        steps = [
          {type: 'function_call', id: 's1', name: 'set_setup', arguments: {name: 'Setup 2', upFaceId: 4}},
          {type: 'function_call', id: 's2', name: 'set_origin', arguments: {setup: 'Setup 1', xy: 'front-left'}},
          {type: 'function_call', id: 's3', name: 'select_faces', arguments: {faceIds: [6]}},
        ];
      } else {
        steps = [{type: 'model_output', content: [{type: 'text', text: 'Configured Setup 2 (G55, Face #4 up) and moved Setup 1 origin to front-left.'}]}];
      }
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `su${step}`, steps})});
    });

    await ui.locator('#cam-chat-input').fill('Create Setup 2 from bottom face and move Setup 1 to front-left');
    await ui.locator('#cam-chat-send').click();
    await expect(ui.locator('#cam-agent-status')).toContainText('Configured Setup 2', {timeout: 10_000});

    // the agent's setup gets a tab; Setup 1 stays selected
    await expect(ui.locator('#cam-sub-tabs [data-setup]')).toHaveText(['Setup 1', 'Setup 2']);
    await expect(ui.locator('#cam-tab-setup-1')).toHaveAttribute('data-active', 'true');
    await ui.locator('#cam-tab-setup-2').click();
    await expect(ui.locator('#cam-setup-summary')).toContainText('Face #4');
    await ui.locator('#cam-setup-summary').click();
    await expect(ui.locator('#cam-setup-z-locked')).toContainText('Face #4');
    await ui.locator('#cam-tab-setup-1').click();

    await ui.locator('#cam-tab-inspect').click();
    await expect(ui.locator('#step-face-info')).toContainText('WorkX2.500 Y5.000 Z0.000');
  });

  test('[E53] [R116] [R115] Generate G-code runs contour generation via Electron bridge and opens Program tab', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    await ui.addInitScript(() => {
      (window as any).touchncCam = {
        generateGCode: async (req: any) => {
          (window as any).__lastCamReq = {wcs: req.setup.wcs, opCount: req.operations.length, dia: req.tools[0]?.diameterMm};
          return {
            ok: true,
            gcode: [
              '(STOCK L=14.000 W=14.000 H=11.000)',
              'G21',
              'G54',
              'M6 T1',
              '(TOOL T1 TYPE=FLAT D=3.000)',
              'M3 S12000',
              'G0 Z5.000',
              'G0 X0.500 Y0.500',
              'G1 Z-2.000 F200',
              'G1 X13.500 Y0.500 F800',
              'G1 X13.500 Y13.500 F800',
              'G1 X0.500 Y13.500 F800',
              'G1 X0.500 Y0.500 F800',
              'G0 Z5.000',
              'M5',
              'M30',
              '',
            ].join('\n'),
            operations: [{id: 1, name: 'Outer contour', status: 'ok', moves: 8}],
            seconds: 1.1,
          };
        },
      };
    });
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});

    let step = 0;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      const steps = step == 1
          ? [{type: 'function_call', id: 'g1', name: 'set_plan', arguments: {
            name: 'Cube Contour',
            operations: [{type: 'contour', name: 'Outer contour', toolDescription: '3mm flat 2FL', side: 'outside', cutDirection: 'climb', stepdownMm: 2}],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Contour plan ready.'}]}];
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `cg${step}`, steps})});
    });

    await ui.locator('#cam-chat-input').fill('Create a contour plan');
    await ui.locator('#cam-chat-send').click();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(1, {timeout: 10_000});

    await ui.locator('#cam-tab-setup-1').click();
    await expect(ui.locator('#cam-plan-generate')).toBeEnabled();
    await ui.locator('#cam-plan-generate').click();

    // Simulator fixture has non-zero tool offsets and T1 is "Reference endmill" != "3mm flat 2FL":
    // TouchNC warns before replacing the tool table and clearing offsets ([R116], [M23]).
    await expect(ui.locator('#cam-tool-replace')).toBeVisible();
    await expect(ui.locator('#cam-tool-replace')).toContainText('Replace tool table?');
    await ui.locator('#cam-tool-replace-confirm').click();

    await expect(ui.locator('#filename')).toContainText('/Cube_Contour.nc', {timeout: 10_000});
    const sent = await ui.evaluate(() => (window as any).__lastCamReq);
    expect(sent).toEqual({wcs: 'G54', opCount: 1, dia: 3});
    // Generate G-code replaces the tool table with the program's tools (T1 set, T2 emptied)
    await sim.waitFor(async () => {
      const cmds = await sim.commands();
      expect(cmds).toContain('$T1=3mm flat 2FL,0');
      expect(cmds).toContain('$T2=--,0');
    }, 10_000);

    // Pressing Run uploads the in-memory generated G-code to SD before sending $sd/run= (no error:66)
    await sim.clearCommands();
    await ui.locator('#btn-start').click();
    const anyway = ui.getByRole('button', {name: 'Yes'});
    if (await anyway.isVisible({timeout: 500}).catch(() => false)) {
      await anyway.click();
    }
    await sim.waitFor(async () => {
      expect(await sim.commands()).toContain('$sd/run=/Cube_Contour.nc');
    }, 10_000);
    await expect(ui.locator('#messages-drawer-log')).not.toContainText('error:66');
  });

  test('[E56] [E92] [R119] [R121] [R158] clicking contour and pocket ops in the setup tab simulates stock removal, toggles toolpaths, caches, runs live playback, and returns to model', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    await ui.addInitScript(() => {
      (window as any).__camSimCalls = 0;
      (window as any).touchncCam = {
        generateGCode: async (req: any) => {
          (window as any).__camSimCalls += 1;
          // selected ops (the rest of the setup rides along as context only for the deviation analysis)
          const selected = req.operations.filter((o: any) => !o.contextOnly);
          (window as any).__lastSimOpNames = selected.map((o: any) => o.name);
          const body = selected.flatMap((o: any, i: number) => [
            `(OP ${o.name})`,
            'G0 Z5.000',
            `G0 X${-4 + i}.000 Y${-4 + i}.000`,
            `G1 Z-${2 + i}.000 F200`,
            `G1 X${4 - i}.000 Y${-4 + i}.000 F800`,
            `G1 X${4 - i}.000 Y${4 - i}.000 F800`,
            `G1 X${-4 + i}.000 Y${4 - i}.000 F800`,
            `G1 X${-4 + i}.000 Y${-4 + i}.000 F800`,
            'G0 Z5.000',
          ]);
          return {
            ok: true,
            gcode: [
              '(STOCK 10.000 x 10.000 x 10.000)',
              '(TOOL T1 TYPE=FLAT D=3.000)',
              'G21 G90 G17 G54',
              'M3 S12000',
              ...body,
              'M5',
              'M30',
              '',
            ].join('\n'),
            operations: selected.map((o: any) => ({id: o.id, name: o.name, status: 'ok', moves: 8})),
            seconds: 0.4,
          };
        },
      };
    });
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});

    let step = 0;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      const steps = step == 1
          ? [{type: 'function_call', id: 's1', name: 'set_plan', arguments: {
            name: 'Cube Ops',
            operations: [
              {type: 'contour', name: 'Outer contour', toolDescription: '3mm flat 2FL', side: 'outside', cutDirection: 'climb', stepdownMm: 2},
              {type: 'pocket', name: 'Inner pocket', toolDescription: '3mm flat 2FL', faceIds: [6], cutDirection: 'climb', stepdownMm: 2, stepoverPercent: 50},
            ],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Plan ready.'}]}];
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `sp${step}`, steps})});
    });

    await ui.locator('#cam-chat-input').fill('Create two contour ops');
    await ui.locator('#cam-chat-send').click();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(2, {timeout: 10_000});

    // Click operation 1 -> generates only op 1, simulates stock, shows #step-sim-bar with Toolpath off
    const card0 = ui.locator('.camPlanOp').nth(0);
    const card1 = ui.locator('.camPlanOp').nth(1);
    await card0.click();
    await expect(ui.locator('#step-sim-bar')).toBeVisible({timeout: 10_000});
    await expect(ui.locator('#step-sim-bar')).toHaveAttribute('data-label', 'Stock after: Outer contour');
    await expect(ui.locator('#step-sim-paths')).not.toHaveClass(/\bbtnOn\b/);
    await expect(ui.locator('#step-sim-stock')).toHaveClass(/\bbtnOn\b/);
    await expect(ui.locator('#step-sim-label')).toHaveCount(0);  // no text label in the bar
    expect(await ui.evaluate(() => (window as any).__lastSimOpNames)).toEqual(['Outer contour']);
    expect(await ui.evaluate(() => (window as any).__camSimCalls)).toBe(1);

    // Click operation 2 -> toggles op 2 ON alongside op 1, simulating BOTH operations together
    await card1.click();
    await expect(ui.locator('#step-sim-bar')).toHaveAttribute('data-label', 'Stock after: 2 operations', {timeout: 10_000});
    await expect(card0).toHaveClass(/camPlanOpSelected/);
    await expect(card1).toHaveClass(/camPlanOpSelected/);
    expect(await ui.evaluate(() => (window as any).__lastSimOpNames)).toEqual(['Outer contour', 'Inner pocket']);
    expect(await ui.evaluate(() => (window as any).__camSimCalls)).toBe(2);

    // Toggle Toolpath on and off
    await ui.locator('#step-sim-paths').click();
    await expect(ui.locator('#step-sim-paths')).toHaveClass(/\bbtnOn\b/);
    await ui.locator('#step-sim-paths').click();
    await expect(ui.locator('#step-sim-paths')).not.toHaveClass(/\bbtnOn\b/);

    // Toggle Stock off (toolpath-only view) and back on
    await ui.locator('#step-sim-stock').click();
    await expect(ui.locator('#step-sim-stock')).not.toHaveClass(/\bbtnOn\b/);
    await ui.locator('#step-sim-stock').click();
    await expect(ui.locator('#step-sim-stock')).toHaveClass(/\bbtnOn\b/);

    // Back to model hides #step-sim-bar and clears all selected cards
    await ui.locator('#step-sim-back').click();
    await expect(ui.locator('#step-sim-bar')).toBeHidden();
    await expect(card0).not.toHaveClass(/camPlanOpSelected/);
    await expect(card1).not.toHaveClass(/camPlanOpSelected/);

    // Clicking op 1 again uses the cache (no third FreeCAD call), and clicking it again toggles back to model
    await card0.click();
    await expect(ui.locator('#step-sim-bar')).toBeVisible();
    await expect(ui.locator('#step-sim-bar')).toHaveAttribute('data-label', 'Stock after: Outer contour');
    expect(await ui.evaluate(() => (window as any).__camSimCalls)).toBe(2);
    await card0.click();
    await expect(ui.locator('#step-sim-bar')).toBeHidden();

    // [E92] [R158] Simulate button selects all supported ops of the active setup and starts live playback
    await expect(ui.locator('#cam-plan-simulate')).toBeEnabled();
    await ui.locator('#cam-plan-simulate').click();
    await expect(ui.locator('#step-sim-bar')).toBeVisible({timeout: 10_000});
    await expect(ui.locator('#step-sim-controls')).toBeVisible();
    await expect(ui.locator('#step-sim-reset')).toBeVisible();  // the Program tab's panel ([R170])
    await expect(card0).toHaveClass(/camPlanOpSelected/);
    await expect(card1).toHaveClass(/camPlanOpSelected/);
    await expect(ui.locator('#step-sim-play')).toHaveClass(/\bbtnOn\b/);
    await expect(ui.locator('#step-sim-speed')).toHaveText('10×');
    await ui.locator('#step-sim-speed').click();
    await expect(ui.locator('#step-sim-speed')).toHaveText('25×');
    await ui.locator('#step-sim-play').click();
    await expect(ui.locator('#step-sim-play')).not.toHaveClass(/\bbtnOn\b/);
    await ui.locator('#step-sim-next-op').click();
    await expect(ui.locator('#step-sim-info')).toContainText('2/2 Inner pocket');
    await ui.locator('#step-sim-back').click();
    await expect(ui.locator('#step-sim-bar')).toBeHidden();
    await expect(card0).not.toHaveClass(/camPlanOpSelected/);
    await expect(card1).not.toHaveClass(/camPlanOpSelected/);
  });

  test('[R131] [R108] [R119] a chamfer operation shows its width and extra depth, enables Generate and previews its stock', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    await ui.addInitScript(() => {
      (window as any).touchncCam = {
        generateGCode: async (req: any) => {
          const op = req.operations.find((o: any) => !o.contextOnly);
          (window as any).__chamferReq = {
            type: op.type, chamferWidthMm: op.chamferWidthMm, extraDepthMm: op.extraDepthMm,
            tool: req.tools.find((t: any) => t.number == op.toolNumber),
          };
          return {
            ok: true,
            gcode: [
              '(STOCK L=10.000 W=10.000 H=10.000)',
              '(12mm 90deg chamfer)',
              '(TOOL T1 TYPE=CHAMFER D=12.000 ANGLE=90.00)',
              'G21 G90 G17 G54',
              'M3 S12000',
              'G0 Z5.000',
              'G0 X-5.200 Y-5.200',
              'G1 Z-0.700 F200',
              'G1 X5.200 Y-5.200 F600',
              'G1 X5.200 Y5.200 F600',
              'G1 X-5.200 Y5.200 F600',
              'G1 X-5.200 Y-5.200 F600',
              'G0 Z5.000',
              'M5',
              'M30',
              '',
            ].join('\n'),
            operations: [{id: op.id, name: op.name, type: 'chamfer', status: 'ok', moves: 7, message: 'Chamfer 0.500 mm with a 90° tool, 1 edge chain(s), deepest Z-0.700'}],
            seconds: 0.3,
          };
        },
      };
    });
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});

    let step = 0;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      const steps = step == 1
          ? [{type: 'function_call', id: 'c1', name: 'set_plan', arguments: {
            name: 'Cube chamfer',
            operations: [{type: 'chamfer', name: 'Edge chamfer', toolDescription: '12mm 90deg chamfer', faceIds: [6],
              chamferWidthMm: 0.5, extraDepthMm: 0.2, side: 'inside', cutDirection: 'climb'}],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Chamfer planned.'}]}];
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `ch${step}`, steps})});
    });
    await ui.locator('#cam-chat-input').fill('Chamfer the top edges 0.5 mm');
    await ui.locator('#cam-chat-send').click();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(1, {timeout: 10_000});

    // the card shows the chamfer width and extra depth in mm, and no side (found from the part)
    const card = ui.locator('.camPlanOp').nth(0);
    const value = (label: string) => card.locator('.camPlanOpLabel', {hasText: new RegExp(`^${label}$`)}).locator('xpath=following-sibling::*[1]');
    await expect(value('Type')).toHaveText('Chamfer');
    await expect(value('Chamfer')).toHaveText('0.50 mm');
    await expect(value('Extra depth')).toHaveText('0.20 mm');
    await expect(card.locator('.camPlanOpLabel', {hasText: /^Side$/})).toHaveCount(0);
    await expect(ui.locator('#cam-plan-generate')).toBeEnabled();

    // tapping the card generates the chamfer over the bridge and previews the V-tool stock
    await card.click();
    await expect(ui.locator('#step-sim-bar')).toBeVisible({timeout: 10_000});
    await expect(ui.locator('#step-sim-bar')).toHaveAttribute('data-label', 'Stock after: Edge chamfer');
    expect(await ui.evaluate(() => (window as any).__chamferReq)).toEqual({
      type: 'chamfer', chamferWidthMm: 0.5, extraDepthMm: 0.2,
      tool: {number: 1, name: '12mm 90deg chamfer', type: 'CHAMFER', diameterMm: 12, tipAngleDeg: 90},
    });
    await ui.locator('#step-sim-back').click();
    await expect(ui.locator('#step-sim-bar')).toBeHidden();
  });

  test('[E61] [E64] [R123] [R125] [R126] [R127] the agent verifies operations with simulate_operations, op cards show the verdicts and reuse the result', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    await ui.addInitScript(() => {
      const w = window as any;
      w.__camSimCalls = 0;
      w.__gougeFlags = [];
      w.__simGate = new Promise<void>(resolve => (w.__releaseSim = resolve));
      w.touchncCam = {
        generateGCode: async (req: any) => {
          w.__camSimCalls += 1;
          w.__gougeFlags.push(!!req.gougeCheck);
          w.__deviationFlags = [...(w.__deviationFlags ?? []), !!req.deviationCheck];
          await w.__simGate;
          const ops = req.operations.filter((o: any) => !o.contextOnly);
          return {
            ok: true,
            gcode: [
              '(STOCK L=10.000 W=10.000 H=10.000)',
              '(3mm flat 2FL)',
              '(TOOL T1 TYPE=FLAT D=3.000)',
              'G21 G90 G17 G54',
              '(Outer contour)',
              'M3 S12000',
              'G0 Z5.000',
              'G0 X-4.000 Y-4.000',
              'G1 Z-2.000 F200',
              'G1 X4.000 Y-4.000 F800',
              'G1 X4.000 Y4.000 F800',
              'G0 Z5.000',
              '(Inner pocket)',
              'G0 X0.000 Y0.000',
              'G1 Z-3.000 F200',
              'G1 X1.000 Y0.000 F800',
              'G0 Z5.000',
              'M5',
              'M30',
              '',
            ].join('\n'),
            operations: req.operations.map((o: any) => ({id: o.id, name: o.name, type: o.type, status: 'ok', moves: 5, cycleTime: '00:00:05'})),
            seconds: 0.4,
            ...(req.gougeCheck ? {gouge: {
              checked: true, toleranceMm: 0.02, ok: true, volumeMm3: 0, maxDepthMm: 0, locationCount: 0, locations: [],
              operations: ops.map((o: any) => ({id: o.id, name: o.name, volumeMm3: 0, maxDepthMm: 0, toleranceMm: 0.02})), seconds: 0.2,
            }} : {}),
            ...(req.deviationCheck ? {leftover: {checked: true, seconds: 0.1, operations: ops.map((o: any) => ({
              id: o.id, name: o.name, toleranceMm: 0.02, stockToLeaveMm: 0, checked: true, faceCount: 2, samples: 300,
              resolutionMm: 0.6, maxMm: o.type == 'pocket' ? 0.4 : 0.004, meanMm: 0.1, inTolPercent: o.type == 'pocket' ? 92 : 100,
              overPercent: o.type == 'pocket' ? 8 : 0, underPercent: 0, restPercent: o.type == 'pocket' ? 100 : 0,
              undercutPercent: 0, overOnFloorsPercent: 0, faces: [],
            })),
            ...(req.planCheck ? {plan: {
              opIds: ops.map((o: any) => o.id), toleranceMm: 0.02, checked: true, faceCount: 3, samples: 500, resolutionMm: 0.6,
              maxMm: 0.03, robustMaxMm: 0.008, robustExcessMm: 0.008, robustUnderMm: 0, meanMm: 0.003, inTolPercent: 99.8,
              overPercent: 0.2, underPercent: 0, restPercent: 0, undercutPercent: 0, overOnFloorsPercent: 0, faces: [],
            }} : {}),
            }} : {}),
          };
        },
      };
    });
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});

    let step = 0;
    let simResult: any;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      const body = route.request().postDataJSON();
      if (step == 3) simResult = body.input[0];
      const steps = step == 1
          ? [{type: 'function_call', id: 'v1', name: 'set_plan', arguments: {
            name: 'Cube Ops',
            operations: [
              {type: 'contour', name: 'Outer contour', toolDescription: '3mm flat 2FL', side: 'outside', cutDirection: 'climb', stepdownMm: 2},
              {type: 'pocket', name: 'Inner pocket', toolDescription: '3mm flat 2FL', faceIds: [6], cutDirection: 'climb', stepdownMm: 2},
            ],
          }}]
          : step == 2
              ? [{type: 'function_call', id: 'v2', name: 'simulate_operations', arguments: {}}]
              : [{type: 'model_output', content: [{type: 'text', text: 'Verified: Z -2 and -3 reached, no gouges, 0 validator errors.'}]}];
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `v${step}`, steps})});
    });

    await sim.clearCommands();
    await ui.locator('#cam-chat-input').fill('Create and verify two ops');
    await ui.locator('#cam-chat-send').click();

    // While FreeCAD runs, the one-line status shows the live activity; the 3D view stays on the model
    await expect(ui.locator('#cam-agent-status')).toContainText('Simulating operations', {timeout: 10_000});
    await ui.evaluate(() => (window as any).__releaseSim());
    await expect(ui.locator('#cam-agent-status')).toContainText('Verified: Z -2 and -3 reached', {timeout: 10_000});
    await expect(ui.locator('#step-sim-bar')).toBeHidden();

    // The agent got compact results (both ops, Z levels, gouge check) plus a PNG of the simulated stock
    expect(simResult).toMatchObject({type: 'function_result', call_id: 'v2', name: 'simulate_operations'});
    const data = JSON.parse(simResult.result[0].text);
    expect(data.ok).toBe(true);
    expect(data.operations.map((o: any) => [o.name, o.status, o.zLevelsMm])).toEqual([
      ['Outer contour', 'ok', [-2]],
      ['Inner pocket', 'ok', [-3]],
    ]);
    expect(data.gouge).toMatchObject({checked: true, ok: true});
    expect(data.simulation.removedVolumeMm3).toBeGreaterThan(0);
    expect(simResult.result[1]).toMatchObject({type: 'image', mime_type: 'image/png'});
    expect(simResult.result[1].data.length).toBeGreaterThan(100);
    expect(await ui.evaluate(() => (window as any).__gougeFlags)).toEqual([true]);
    expect(await ui.evaluate(() => (window as any).__deviationFlags)).toEqual([true]);
    expect(data.verdicts).toEqual({pass: 1, leftover: 1});
    expect(data.operations[1].deviation).toMatchObject({verdict: 'leftover', reason: expect.stringContaining('rest material')});

    // The op card headers show the verdict badges from the agent's simulation (clicking opens details dialog)
    const verify0 = ui.locator('.camPlanOp').nth(0).locator('.camPlanVerify');
    const verify1 = ui.locator('.camPlanOp').nth(1).locator('.camPlanVerify');
    await expect(verify0).toHaveAttribute('data-verdict', 'pass');
    await expect(verify0).toContainText('Pass');
    await expect(verify1).toHaveAttribute('data-verdict', 'leftover');
    await expect(verify1).toContainText('Leftover');
    await verify1.click();
    const verifyDialog = ui.locator('#cam-verify-dialog');
    await expect(verifyDialog).toContainText('0.40 mm');
    await expect(verifyDialog).toContainText('92%');
    await ui.locator('#cam-verify-dialog-close').click();
    await expect(verifyDialog).toHaveCount(0);

    // The agent gets the result after all operations; the UI has no plan summary box, and the top bar has Verify ([R146])
    expect(data.afterAllOperations).toMatchObject({verdict: 'pass', leftover: {robustMaxMm: 0.008}});
    await expect(ui.locator('#cam-plan-info')).toHaveCount(0);
    await expect(ui.locator('#cam-plan-verify')).toBeVisible();
    await expect(ui.locator('#cam-plan-verify')).toBeEnabled();
    // read-only: no tool-table writes and no SD access (set_plan only reads the table with $TT)
    expect((await sim.commands()).filter(c => /^\$T\d+=/.test(c) || /^\$sd\//i.test(c))).toEqual([]);

    // Card 1 alone is a new selection (one FreeCAD call, WITHOUT gouge/deviation checks, [R119]);
    // adding card 2 selects the pair the agent already simulated, from the shared cache without another call
    await ui.locator('.camPlanOp').nth(0).click();
    await expect(ui.locator('#step-sim-bar')).toHaveAttribute('data-label', 'Stock after: Outer contour', {timeout: 10_000});
    expect(await ui.evaluate(() => (window as any).__camSimCalls)).toBe(2);
    expect(await ui.evaluate(() => (window as any).__gougeFlags)).toEqual([true, false]);
    expect(await ui.evaluate(() => (window as any).__deviationFlags)).toEqual([true, false]);
    await ui.locator('.camPlanOp').nth(1).click();
    await expect(ui.locator('#step-sim-bar')).toHaveAttribute('data-label', 'Stock after: 2 operations', {timeout: 10_000});
    expect(await ui.evaluate(() => (window as any).__camSimCalls)).toBe(2);

    // Tapping Verify runs deviation analysis on demand ([R146], [E77]) without leaving the CAM tab
    await ui.locator('#cam-plan-verify').click();
    await expect.poll(() => ui.evaluate(() => (window as any).__camSimCalls)).toBe(3);
    expect(await ui.evaluate(() => (window as any).__gougeFlags)).toEqual([true, false, true]);
    expect(await ui.evaluate(() => (window as any).__deviationFlags)).toEqual([true, false, true]);
    await expect(verify0).toHaveAttribute('data-verdict', 'pass');
    await expect(verify1).toHaveAttribute('data-verdict', 'leftover');
  });

  test('[E58] [R120] persists CAM setups and operations across page reloads and re-opening the STEP file', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});

    // Switch to Tube stock and create a 1-op plan
    await ui.locator('#step-stock').click();
    await ui.locator('#cam-stock-tube').click();
    await expect(ui.locator('#cam-setup-stock')).toContainText('OD Ø14.14 / ID Ø7.07');
    await ui.locator('#cam-stock-dialog-close').click();

    let step = 0;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      const steps = step == 1
          ? [{
            type: 'function_call', id: 'sv1', name: 'set_plan', arguments: {
              name: 'Saved cube',
              operations: [{type: 'contour', name: 'Saved contour', toolNumber: 1, faceIds: [6]}],
            },
          }]
          : [{type: 'model_output', content: [{type: 'text', text: 'Plan saved.'}]}];
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `sv${step}`, steps})});
    });

    await ui.locator('#cam-chat-input').fill('Save contour op');
    await ui.locator('#cam-chat-send').click();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(1, {timeout: 10_000});
    await expect(ui.locator('#cam-plan-pane')).toContainText('Saved contour');

    // Reload app (simulated restart) and switch to CAM -> restores model, tube stock, and Plan (1)
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await expect(ui.locator('#step-title')).toHaveText('rounded-cube.step', {timeout: 20_000});
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(1);
    await expect(ui.locator('#cam-plan-pane')).toContainText('Saved contour');
    await ui.locator('#step-stock').click();
    await expect(ui.locator('#cam-setup-stock')).toContainText('OD Ø14.14 / ID Ø7.07');
    await ui.locator('#cam-stock-dialog-close').click();

    // Clear removes cached session so next reload starts empty, and re-opening the plain un-embedded STEP starts at Plan (0)
    await ui.locator('#step-clear').click();
    await expect(ui.locator('#step-empty')).toBeVisible();
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    await expect(ui.locator('#step-empty')).toBeVisible();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(0);

    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(0);
  });

  test('[E75] [R136] [R138] [R139] [R141] a plan embedded in an SD STEP file survives Clear and re-opening; a changed tool asks', async ({ui, sim}) => {
    sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'AIzaE2ETestKey'}));
    sim.writeFile('localfs', 'tools.json', JSON.stringify({version: 1, tools: {}}));
    const original = fs.readFileSync(ROUNDED_STEP, 'latin1');
    sim.writeFile('sd', 'rounded.step', original);
    const sdPath = path.join(sim.files, 'sd', 'rounded.step');
    await reloadUI(ui);
    await ui.locator('#CAM').click();
    const openFromSd = async () => {
      await ui.locator('#step-open-sd').click();
      await ui.locator('.fsFileName', {hasText: 'rounded.step'}).click();
    };
    await openFromSd();
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});

    let step = 0;
    await ui.route('https://generativelanguage.googleapis.com/v1/interactions', async route => {
      step++;
      const steps = step == 1
          ? [{type: 'function_call', id: 'em1', name: 'set_plan', arguments: {
            name: 'Embedded cube', operations: [{type: 'contour', name: 'Embedded contour', toolNumber: 1, faceIds: [6]}],
          }}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Done.'}]}];
      await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({id: `em${step}`, steps})});
    });
    await ui.locator('#cam-chat-input').fill('Plan a contour');
    await ui.locator('#cam-chat-send').click();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(1, {timeout: 10_000});
    expect(fs.readFileSync(sdPath, 'latin1')).toBe(original);  // SD files are saved on close only

    // Clear closes the file: the plan is written into it (temp upload + rename), geometry untouched
    await ui.locator('#step-clear').click();
    await expect.poll(() => fs.readFileSync(sdPath, 'latin1').includes('/* TOUCHNC-CAM v1'), {timeout: 10_000}).toBe(true);
    const saved = fs.readFileSync(sdPath, 'latin1');
    expect(saved.replace(/\/\* TOUCHNC-CAM v1[\s\S]*?\*\/\r?\n(?=END-ISO-10303-21;)/, '')).toBe(original);
    expect(saved).toContain('"name":"Embedded contour"');
    expect(saved).toContain('"tools":[{"number":1,"name":"Reference endmill"');
    expect(sim.fileExists('sd', 'rounded.step.touchnc.tmp')).toBe(false);

    // re-opening restores the plan from the file itself (not from this browser's storage)
    await ui.evaluate(() => localStorage.removeItem('touchnc.cam.plans'));
    await openFromSd();
    await expect(ui.locator('#cam-plan-pane')).toContainText('Embedded contour', {timeout: 20_000});
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(1);
    await expect(ui.locator('#cam-tool-conflict')).toHaveCount(0);

    // another tool in T1 now: the user is asked, and Use T4 adds the plan's tool to T4
    await sim.command('$T1=6mm ball 2FL,0');
    await ui.locator('#step-clear').click();
    await sim.clearCommands();
    await openFromSd();
    const dialog = ui.locator('#cam-tool-conflict');
    await expect(dialog).toContainText('Tool conflict', {timeout: 20_000});
    await expect(dialog).toContainText('rounded.step uses T1 Reference endmill');
    await expect(dialog).toContainText('but T1 in the tool table is 6mm ball 2FL');
    expect((await sim.commands()).filter(c => /^\$T\d+=/.test(c))).toEqual([]);
    await ui.locator('#cam-tool-renumber').click();
    await expect(ui.locator('#cam-plan-pane .camPlanOp')).toHaveCount(1);
    await expect.poll(async () => (await sim.commands()).filter(c => /^\$T\d+=/.test(c))).toEqual(['$T4=Reference endmill,0']);
  });

  test('[R144] a STEP file opened from this device in a browser downloads with its plan embedded', async ({ui}) => {
    await ui.locator('#CAM').click();
    await expect(ui.locator('#step-download')).toBeHidden();
    await ui.locator('#step-file-input').setInputFiles(ROUNDED_STEP);
    await expect(ui.locator('#step-info')).toContainText('7 faces', {timeout: 20_000});
    const [download] = await Promise.all([ui.waitForEvent('download'), ui.locator('#step-download').click()]);
    expect(download.suggestedFilename()).toBe('rounded-cube.step');
    const text = fs.readFileSync(await download.path(), 'latin1');
    expect(text).toContain('/* TOUCHNC-CAM v1');
    expect(text).toContain('"format":"touchnc-cam"');
    expect(text.replace(/\/\* TOUCHNC-CAM v1[\s\S]*?\*\/\r?\n(?=END-ISO-10303-21;)/, '')).toBe(fs.readFileSync(ROUNDED_STEP, 'latin1'));
  });

  test('[E36] [R96] shows an error badge for corrupt STEP bytes', async ({ui}) => {
    await ui.locator('#CAM').click();
    await ui.locator('#step-file-input').setInputFiles({
      name: 'corrupt.step',
      mimeType: 'application/step',
      buffer: Buffer.from('not valid STEP content'),
    });
    await expect(ui.locator('#step-alert')).toBeVisible({timeout: 20_000});
    await expect(ui.locator('#step-alert')).toContainText('corrupt.step');
    await expect(ui.locator('#step-empty')).toBeVisible();
  });
});
