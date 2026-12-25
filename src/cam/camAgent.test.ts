import * as fs from 'fs';
import * as path from 'path';
import {buildStepModel, OcctResult, StepModel} from '../step/stepModel';
import {CamAgentContext} from './camTools';
import {emptyPlan} from './machiningPlan';
import {CAM_SYSTEM_PROMPT, GEMINI_INTERACTIONS_URL, MAX_TOOL_CALLS_PER_TURN, runCamAgentTurn} from './camAgent';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{
  ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult
}> = require('occt-import-js');

let roundedModel: StepModel;

beforeAll(async () => {
  const occt = await occtImportJs();
  const raw = occt.ReadStepFile(
      new Uint8Array(fs.readFileSync(path.join(__dirname, '../step/testdata/rounded-cube.step'))),
      {linearUnit: 'millimeter'},
  );
  roundedModel = buildStepModel(raw, 'rounded-cube.step', 'local');
});

function makeCtx(): CamAgentContext {
  let selectedFaceIds: number[] = [];
  let selectedEdgeIds: number[] = [];
  return {
    model: roundedModel,
    get selectedFaceIds() { return selectedFaceIds; },
    get selectedEdgeIds() { return selectedEdgeIds; },
    partVisible: [true],
    showEdges: true,
    showAxes: true,
    selectFaces: ids => (selectedFaceIds = [...ids]),
    selectEdges: ids => (selectedEdgeIds = [...ids]),
    clearSelection: () => { selectedFaceIds = []; selectedEdgeIds = []; },
    setView: jest.fn(),
    captureViewport: () => 'BASE64PNGDATA',
    plan: emptyPlan(),
    commitPlan: () => {},
  };
}

describe('CAM Gemini Interactions agent (camAgent.ts)', () => {
  test('[E38] [E39] [R100] [R101] executes Interactions API tool loop with matching call_id and PNG snapshot', async () => {
    const ctx = makeCtx();
    const badges: string[] = [];
    const calls: Array<{ url: string; headers: any; body: any }> = [];

    const fetchMock = jest.fn(async (url: any, init: any): Promise<any> => {
      const body = JSON.parse(init.body);
      calls.push({url: String(url), headers: init.headers, body});
      if (calls.length == 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'int_step1',
            status: 'requires_action',
            steps: [
              {type: 'function_call', id: 'fc_1', name: 'list_edges', arguments: {kind: 'circular'}},
              {type: 'function_call', id: 'fc_2', name: 'capture_viewport', arguments: {view: 'iso'}},
            ],
          }),
        };
      }
      if (calls.length == 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'int_step2',
            status: 'requires_action',
            steps: [
              {type: 'function_call', id: 'fc_3', name: 'select_edges', arguments: {edgeIds: [8, 9]}},
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'int_final',
          status: 'completed',
          steps: [
            {type: 'model_output', content: [{type: 'text', text: 'Selected curved **Edges #8 and #9** (R = 5.00 mm).'}]},
          ],
        }),
      };
    }) as any;

    const res = await runCamAgentTurn({
      question: 'Select the curved edges',
      apiKey: 'AIzaTestSecretKey',
      model: 'gemini-4-hydrogen',
      getContext: () => ctx,
      onToolUsed: b => badges.push(b.label),
      fetchImpl: fetchMock,
    });

    expect(calls).toHaveLength(3);
    expect(calls[0].url).toBe(GEMINI_INTERACTIONS_URL);
    expect(calls[0].headers['x-goog-api-key']).toBe('AIzaTestSecretKey');
    expect(calls[0].body.model).toBe('gemini-4-hydrogen');
    expect(calls[0].body.generation_config).toEqual({thinking_level: 'medium'});
    expect(calls[0].body.tools).toHaveLength(33);
    expect(JSON.stringify(calls[0].body)).not.toContain('AIzaTestSecretKey');

    // Second request chains previous_interaction_id and sends exact call_id + PNG image block
    expect(calls[1].body.previous_interaction_id).toBe('int_step1');
    expect(calls[1].body.input[0]).toMatchObject({type: 'function_result', call_id: 'fc_1', name: 'list_edges'});
    expect(calls[1].body.input[1]).toMatchObject({type: 'function_result', call_id: 'fc_2', name: 'capture_viewport'});
    expect(calls[1].body.input[1].result[1]).toEqual({type: 'image', mime_type: 'image/png', data: 'BASE64PNGDATA'});

    expect(ctx.selectedEdgeIds).toEqual([8, 9]);
    expect(badges).toEqual(['Listed circular edges', 'Captured 3D viewport', 'Selected 2 edges']);
    expect(res.answer).toContain('Edges #8 and #9');
    expect(res.interactionId).toBe('int_final');
  });

  test('[R100] sends the Gemini Thinking preference as generation_config.thinking_level', async () => {
    const bodies: any[] = [];
    const fetchMock = jest.fn(async (_url: any, init: any): Promise<any> => {
      bodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({id: 'int_t', status: 'completed', steps: [{type: 'model_output', content: [{type: 'text', text: 'ok'}]}]}),
      };
    }) as any;
    await runCamAgentTurn({
      question: 'Hi',
      apiKey: 'AIzaKey',
      model: 'gemini-4-neon',
      thinkingLevel: 'high',
      getContext: () => makeCtx(),
      onToolUsed: () => {},
      fetchImpl: fetchMock,
    });
    expect(bodies[0].generation_config).toEqual({thinking_level: 'high'});
  });

  test('[E43] [R104] [R105] reads the tool table, asks for confirmation before add_tool, and returns the outcome', async () => {
    const {tools} = require('../machine/tools');
    for (let n = 1; n <= 15; n++) tools[n].name = n == 1 ? 'Reference endmill' : '--';

    const bodies: any[] = [];
    const replies = [
      [{type: 'function_call', id: 'r1', name: 'get_tool_table', arguments: {}}],
      [{type: 'function_call', id: 'w1', name: 'add_tool', arguments: {name: '6mm ball 2FL'}},
        {type: 'function_call', id: 'w2', name: 'add_tool', arguments: {name: 'dup', number: 1}}],
      [{type: 'model_output', content: [{type: 'text', text: 'Added T2.'}]}],
    ];
    const fetchMock = jest.fn(async (_url: any, init: any): Promise<any> => {
      bodies.push(JSON.parse(init.body));
      const steps = replies[bodies.length - 1];
      return {ok: true, status: 200, json: async () => ({id: `i${bodies.length}`, steps})};
    }) as any;
    const refresh = jest.fn(() => Promise.resolve());
    const confirm = jest.fn(async (action: any) => ({status: 'applied' as const, number: action.number, name: action.name}));
    const badges: string[] = [];

    const res = await runCamAgentTurn({
      question: 'Add a 6 mm ball end mill',
      apiKey: 'AIzaKey',
      model: 'gemini-4-hydrogen',
      getContext: () => makeCtx(),
      onToolUsed: b => badges.push(b.label),
      onRequestConfirmation: confirm,
      refreshToolTable: refresh,
      fetchImpl: fetchMock,
    });

    expect(res.answer).toBe('Added T2.');
    expect(refresh).toHaveBeenCalledTimes(3);  // before get_tool_table and before each add_tool
    const table = JSON.parse(bodies[1].input[0].result[0].text);
    expect(table.emptySlots[0]).toBe(2);

    // valid proposal: card shown, outcome returned; used slot: rejected without a card
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toEqual({tool: 'add_tool', number: 2, name: '6mm ball 2FL', description: 'Add T2: 6mm ball 2FL'});
    expect(bodies[2].input[0]).toMatchObject({type: 'function_result', call_id: 'w1', name: 'add_tool'});
    expect(JSON.parse(bodies[2].input[0].result[0].text)).toEqual({status: 'applied', number: 2, name: '6mm ball 2FL'});
    expect(bodies[2].input[1].is_error).toBe(true);
    expect(JSON.parse(bodies[2].input[1].result[0].text).error).toContain('already used');
    expect(badges).toEqual(['Checked tool table', 'Proposed adding T2']);
  });

  test('[R104] a tool table that cannot be read is reported as an error, never as stale data', async () => {
    const bodies: any[] = [];
    const fetchMock = jest.fn(async (_url: any, init: any): Promise<any> => {
      bodies.push(JSON.parse(init.body));
      const steps = bodies.length == 1
          ? [{type: 'function_call', id: 'r1', name: 'get_tool_table', arguments: {}}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Controller offline.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `i${bodies.length}`, steps})};
    }) as any;
    await runCamAgentTurn({
      question: 'Which tools do I have?',
      apiKey: 'AIzaKey',
      model: 'gemini-4-hydrogen',
      getContext: () => makeCtx(),
      onToolUsed: () => {},
      refreshToolTable: () => Promise.reject(new Error('No reply to $TT')),
      fetchImpl: fetchMock,
    });
    expect(bodies[1].input[0].is_error).toBe(true);
    expect(JSON.parse(bodies[1].input[0].result[0].text).error).toContain('No reply to $TT');
  });

  test('[R100] [R101] enforces the 20-tool-call cap and rejects missing keys or API errors', async () => {
    const ctx = makeCtx();
    await expect(runCamAgentTurn({
      question: 'Hi',
      apiKey: '',
      model: 'gemini-4-hydrogen',
      getContext: () => ctx,
      onToolUsed: () => {},
    })).rejects.toThrow(/Preferences/);

    let reqs = 0;
    const capFetch = jest.fn(async (_url: any, init: any): Promise<any> => {
      reqs++;
      const body = JSON.parse(init.body);
      if (reqs <= MAX_TOOL_CALLS_PER_TURN + 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: `int_${reqs}`,
            status: 'requires_action',
            steps: [{type: 'function_call', id: `fc_${reqs}`, name: 'get_model_summary', arguments: {}}],
          }),
        };
      }
      expect(body.input[0].is_error).toBe(true);
      expect(body.input[0].result[0].text).toContain('Tool call limit');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'int_done',
          status: 'completed',
          steps: [{type: 'model_output', content: [{type: 'text', text: 'Done after cap.'}]}],
        }),
      };
    }) as any;

    const r = await runCamAgentTurn({
      question: 'Loop test',
      apiKey: 'AIzaKey',
      model: 'gemini-4-hydrogen',
      getContext: () => ctx,
      onToolUsed: () => {},
      fetchImpl: capFetch,
    });
    expect(r.answer).toBe('Done after cap.');
  });

  test('[R123] [R101] awaits the async simulate_operations tool and returns its text and image blocks', async () => {
    const {setPlan} = require('./machiningPlan');
    const planRes = setPlan(emptyPlan(roundedModel), {
      name: 'Cube', operations: [{type: 'contour', name: 'Outer contour', toolDescription: '3mm flat 2FL'}],
    }, {model: roundedModel, toolName: () => undefined, toolType: () => 'FLAT'});
    expect(planRes.ok).toBe(true);
    const ctx: CamAgentContext = {
      ...makeCtx(),
      plan: planRes.plan,
      activeSetupName: 'Setup 1',
      // a failed generation keeps the test free of the stock simulator; the loop only needs data + image
      simulateOperations: jest.fn(async () => ({
        ok: false as const, error: 'Outer contour: Native CAM produced no cutting moves.',
        opResults: [{id: 1, name: 'Outer contour', status: 'empty' as const, message: 'Native CAM produced no cutting moves.'}],
      })),
      captureSimulation: jest.fn(() => 'SIMPNG'),
    };
    const bodies: any[] = [];
    const badges: any[] = [];
    const fetchMock = jest.fn(async (_url: any, init: any): Promise<any> => {
      bodies.push(JSON.parse(init.body));
      const steps = bodies.length == 1
          ? [{type: 'function_call', id: 'sim1', name: 'simulate_operations', arguments: {operationIds: [1]}}]
          : [{type: 'model_output', content: [{type: 'text', text: 'Outer contour is empty; fixing.'}]}];
      return {ok: true, status: 200, json: async () => ({id: `i${bodies.length}`, steps})};
    }) as any;

    const res = await runCamAgentTurn({
      question: 'Check the contour', apiKey: 'AIzaKey', model: 'gemini-4-hydrogen',
      getContext: () => ctx, onToolUsed: b => badges.push(b), fetchImpl: fetchMock,
    });
    expect(res.answer).toContain('empty');
    expect(badges).toEqual([{tool: 'simulate_operations', label: 'Simulated 1 operation', activeLabel: 'Simulating 1 operation'}]);
    expect(ctx.simulateOperations).toHaveBeenCalledTimes(1);
    const fr = bodies[1].input[0];
    expect(fr).toMatchObject({type: 'function_result', call_id: 'sim1', name: 'simulate_operations', is_error: true});
    expect(JSON.parse(fr.result[0].text)).toMatchObject({ok: false, operations: [{id: 1, status: 'empty'}]});

    // With an image (successful run stubbed at the tool level), text + PNG blocks are returned
    const camSimulate = require('./camSimulate');
    const spy = jest.spyOn(camSimulate, 'executeSimulateOperations').mockResolvedValue({
      data: {setup: 'Setup 1', ok: true}, imagePngBase64: 'SIMPNG', extraImagesPngBase64: ['SIMPNG2'],
    });
    bodies.length = 0;
    await runCamAgentTurn({
      question: 'Check again', apiKey: 'AIzaKey', model: 'gemini-4-hydrogen',
      getContext: () => ctx, onToolUsed: () => {}, fetchImpl: fetchMock,
    });
    expect(bodies[1].input[0].result).toEqual([
      {type: 'text', text: JSON.stringify({setup: 'Setup 1', ok: true})},
      {type: 'image', mime_type: 'image/png', data: 'SIMPNG'},
      {type: 'image', mime_type: 'image/png', data: 'SIMPNG2'},
    ]);
    spy.mockRestore();
  });

  test('[R123] Stop during simulate_operations cancels the turn', async () => {
    const controller = new AbortController();
    const camSimulate = require('./camSimulate');
    const spy = jest.spyOn(camSimulate, 'executeSimulateOperations').mockImplementation(() => {
      controller.abort();
      return Promise.reject(new DOMException('Cancelled', 'AbortError'));
    });
    const fetchMock = jest.fn(async (): Promise<any> => ({
      ok: true, status: 200,
      json: async () => ({id: 'i1', steps: [{type: 'function_call', id: 's', name: 'simulate_operations', arguments: {}}]}),
    })) as any;
    await expect(runCamAgentTurn({
      question: 'Verify', apiKey: 'AIzaKey', model: 'gemini-4-hydrogen',
      getContext: () => makeCtx(), onToolUsed: () => {}, fetchImpl: fetchMock, signal: controller.signal,
    })).rejects.toMatchObject({name: 'AbortError'});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  test('[R125] the system prompt requires simulating, fixing and re-simulating contour/pocket/slot operations', () => {
    expect(CAM_SYSTEM_PROMPT).toContain('MUST call `simulate_operations`');
    expect(CAM_SYSTEM_PROMPT).toContain('`update_operation`');
    expect(CAM_SYSTEM_PROMPT).toMatch(/call `simulate_operations` again/);
    expect(CAM_SYSTEM_PROMPT).toMatch(/Stub operation types .* cannot be simulated/);
    expect(CAM_SYSTEM_PROMPT).toContain('gouge');
  });

  test('[R125] [R126] [R129] [R130] the system prompt treats a deviation verdict other than pass as something to fix or explain', () => {
    expect(CAM_SYSTEM_PROMPT).toContain('`afterAllOperations`');
    expect(CAM_SYSTEM_PROMPT).toContain('final acceptance check');
    expect(CAM_SYSTEM_PROMPT).toContain('`leftover.leftForLater`');
    expect(CAM_SYSTEM_PROMPT).toContain('`deviation` block with a `verdict`');
    expect(CAM_SYSTEM_PROMPT).toContain('Treat every verdict other than `pass` as something to fix before answering');
    expect(CAM_SYSTEM_PROMPT).toMatch(/Rest material that this tool cannot reach .* explain it and propose a follow-up/);
  });

  test('[R100] [R121] the system prompt instructs finishing roughed pocket walls with inside contour rather than a second pocket', () => {
    expect(CAM_SYSTEM_PROMPT).toMatch(/finish pocket walls after a roughing `pocket` or `adaptive` op with an inside `contour`/);
    expect(CAM_SYSTEM_PROMPT).toContain('rather than a second `pocket`');
    expect(CAM_SYSTEM_PROMPT).toMatch(/finish boss\/perimeter walls after outside `adaptive` roughing with an outside `contour`/);
  });

  test('[R100] the system prompt enforces very brief answers without internal IDs and with helpful solutions', () => {
    expect(CAM_SYSTEM_PROMPT).toContain('Be extremely terse');
    expect(CAM_SYSTEM_PROMPT).toContain('Do not use bulleted lists unless really necessary');
    expect(CAM_SYSTEM_PROMPT).toContain('Never include internal face/edge/operation IDs');
    expect(CAM_SYSTEM_PROMPT).toContain('propose helpful, actionable solutions');
    expect(CAM_SYSTEM_PROMPT).toContain('most efficient, lowest-cycle-time toolpaths possible');
  });
});
