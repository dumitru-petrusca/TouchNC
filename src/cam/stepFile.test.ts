import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const stepFile = require('../../stepFile.cjs');

const STEP = (body: string) => `ISO-10303-21;\nDATA;\n${body}\nENDSEC;\nEND-ISO-10303-21;\n`;
const withBlock = (body: string, plan: string) =>
  STEP(body).replace('END-ISO-10303-21;', `/* TOUCHNC-CAM v1\n{"plan":"${plan}"}\n*/\nEND-ISO-10303-21;`);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const planFile = require('../../planFile.cjs');

describe('[C3] Electron STEP and plan files (stepFile.cjs, planFile.cjs)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-stepfile-'));
  });
  afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

  const services = () => {
    const steps = stepFile.createStepFileService();
    return {steps, plans: planFile.createPlanFileService({isGranted: steps.isGranted, granted: steps.granted})};
  };

  test('[R140] [R240] [C3] only plan files next to granted STEP paths can be read or written', async () => {
    const {steps, plans} = services();
    const part = path.join(dir, 'Part.STEP');
    fs.writeFileSync(part, STEP('#1=X();'));
    const planPath = path.join(dir, 'Part.touchnc');
    expect(await plans.read(part)).toEqual({ok: false, error: 'not a file opened in TouchNC'});
    expect((await plans.write(planPath, '{}', '')).ok).toBe(false);
    expect(steps.grant('relative/Part.STEP')).toBe('');
    expect(steps.grant(path.join(dir, 'notes.txt'))).toBe('');
    expect(steps.grant(part)).toBe(part);
    expect(steps.isGranted(path.join(dir, 'sub', '..', 'Part.STEP'))).toBe(true);
    expect(plans.isAllowedPlan(planPath)).toBe(true);
    expect(plans.isAllowedPlan(path.join(dir, 'Part (conflicted copy).touchnc'))).toBe(true);
    expect(plans.isAllowedPlan(path.join(dir, 'Other.touchnc'))).toBe(false);
    expect(plans.isAllowedPlan(part)).toBe(false);  // never the STEP file
    expect((await plans.write(part, '{}', '*')).ok).toBe(false);
    expect(fs.readFileSync(part, 'utf8')).toBe(STEP('#1=X();'));
    expect((await steps.write(path.join(dir, 'Other.STEP'), Buffer.from(STEP('#1=X();')), '*')).ok).toBe(false);
    // no plan file yet: text null; then the written text
    expect(await plans.read(part)).toEqual({ok: true, path: planPath, text: null});
    expect(await plans.write(planPath, '{"plan":1}\n', '')).toEqual({ok: true, path: planPath, diverted: false});
    expect(await plans.read(part)).toEqual({ok: true, path: planPath, text: '{"plan":1}\n'});
  });

  test('[R140] plan file writes are atomic: temp file in the same folder renamed over the plan file, no leftovers', async () => {
    const {steps, plans} = services();
    const part = path.join(dir, 'Part.STEP');
    fs.writeFileSync(part, STEP('#1=X();'));
    steps.grant(part);
    const planPath = path.join(dir, 'Part.touchnc');
    const renames: string[][] = [];
    const realRename = fs.promises.rename;
    const spy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (a: any, b: any) => {
      renames.push([String(a), String(b)]);
      return realRename(a, b);
    });
    try {
      expect(await plans.write(planPath, 'a', '')).toEqual({ok: true, path: planPath, diverted: false});
    } finally {
      spy.mockRestore();
    }
    expect(renames).toHaveLength(1);
    expect(path.dirname(renames[0][0])).toBe(dir);
    expect(renames[0][1]).toBe(planPath);
    expect(fs.readdirSync(dir).sort()).toEqual(['Part.STEP', 'Part.touchnc']);
    // our own last write is replaced
    expect((await plans.write(planPath, 'b', planFile.contentHash(Buffer.from('a')))).diverted).toBe(false);
    expect(fs.readFileSync(planPath, 'utf8')).toBe('b');
  });

  test('[E198] [R243] [C3] a plan file changed on disk is not overwritten: the conflicted copy is written instead', async () => {
    const {steps, plans} = services();
    const part = path.join(dir, 'Body.STEP');
    fs.writeFileSync(part, STEP('#1=X();'));
    steps.grant(part);
    const planPath = path.join(dir, 'Body.touchnc');
    const copy = path.join(dir, 'Body (conflicted copy).touchnc');
    fs.writeFileSync(planPath, 'edited elsewhere');
    expect(await plans.write(planPath, 'mine', planFile.contentHash(Buffer.from('as read')))).toEqual({ok: true, path: copy, diverted: true});
    expect(fs.readFileSync(planPath, 'utf8')).toBe('edited elsewhere');
    expect(fs.readFileSync(copy, 'utf8')).toBe('mine');
    // unknown content ('?'): an existing file is kept; '' (no file) too
    expect((await plans.write(planPath, 'x', '?')).diverted).toBe(true);
    expect((await plans.write(planPath, 'x', '')).diverted).toBe(true);
    expect(fs.readFileSync(planPath, 'utf8')).toBe('edited elsewhere');
    // a missing plan file is written anew
    fs.rmSync(planPath);
    expect(await plans.write(planPath, 'new', '?')).toEqual({ok: true, path: planPath, diverted: false});
  });

  test('[R137] stripCamBlock removes only the block before the final END-ISO-10303-21;', () => {
    expect(stepFile.stripCamBlock(Buffer.from(withBlock('#1=X();', 'a'))).toString()).toBe(STEP('#1=X();'));
    const kept = STEP('/* TOUCHNC-CAM v1\n{}\n*/\n#1=X();');
    expect(stepFile.stripCamBlock(Buffer.from(kept)).toString()).toBe(kept);
    expect(stepFile.stripCamBlock(new Uint8Array(Buffer.from(withBlock('#1=X();', 'a')))).toString()).toBe(STEP('#1=X();'));
  });

  test('[R252] [E206] [C3] the STEP file is written only for its edit block: atomic, guarded, else the conflicted copy', async () => {
    const {steps} = services();
    const part = path.join(dir, 'Body.STEP');
    const original = STEP('#1=X();');
    fs.writeFileSync(part, original);
    const withEdits = original.replace('ENDSEC;\n', 'ENDSEC;\n/* TOUCHNC-EDITS v1\n[{"faceId":3}]\n*/\n');
    // not granted: refused
    expect((await steps.write(part, Buffer.from(withEdits), planFile.contentHash(Buffer.from(original)))).ok).toBe(false);
    steps.grant(part);
    expect(steps.isAllowedStep(path.join(dir, 'Body (conflicted copy).STEP'))).toBe(true);
    expect(steps.isAllowedStep(path.join(dir, 'Other.STEP'))).toBe(false);
    // the file as read: the edit block is written in place
    const known = planFile.contentHash(Buffer.from(original));
    expect(await steps.write(part, new Uint8Array(Buffer.from(withEdits)), known)).toEqual({ok: true, path: part, diverted: false});
    expect(fs.readFileSync(part, 'utf8')).toBe(withEdits);
    expect(stepFile.stripEditsBlock(fs.readFileSync(part)).toString()).toBe(original);
    expect(fs.readdirSync(dir).filter(f => f.endsWith('.tmp'))).toEqual([]);
    // bytes whose geometry differs from the file go to the conflicted copy, even with the right hash
    const otherModel = STEP('#1=Y();');
    const res = await steps.write(part, Buffer.from(otherModel), planFile.contentHash(Buffer.from(withEdits)));
    expect(res).toEqual({ok: true, path: path.join(dir, 'Body (conflicted copy).STEP'), diverted: true});
    expect(fs.readFileSync(part, 'utf8')).toBe(withEdits);
    // re-exported from CAD meanwhile ([E206]): left alone, the edited copy goes to the conflicted copy
    fs.writeFileSync(part, STEP('#1=Z();'));
    const again = await steps.write(part, Buffer.from(withEdits), planFile.contentHash(Buffer.from(withEdits)));
    expect(again).toEqual({ok: true, path: path.join(dir, 'Body (conflicted copy).STEP'), diverted: true});
    expect(fs.readFileSync(part, 'utf8')).toBe(STEP('#1=Z();'));
    expect(fs.readFileSync(path.join(dir, 'Body (conflicted copy).STEP'), 'utf8')).toBe(withEdits);
    // not a STEP file
    expect((await steps.write(part, Buffer.from('hello'), '*')).ok).toBe(false);
  });
});
