import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const stepFile = require('../../stepFile.cjs');

const STEP = (body: string) => `ISO-10303-21;\nDATA;\n${body}\nENDSEC;\nEND-ISO-10303-21;\n`;
const withBlock = (body: string, plan: string) =>
  STEP(body).replace('END-ISO-10303-21;', `/* TOUCHNC-CAM v1\n{"plan":"${plan}"}\n*/\nEND-ISO-10303-21;`);

describe('[C3] Electron STEP file writes (stepFile.cjs)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touchnc-stepfile-'));
  });
  afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

  test('[R140] [C3] only granted paths (and their .cam.step sibling) can be written', async () => {
    const svc = stepFile.createStepFileService();
    const part = path.join(dir, 'Part.STEP');
    const other = path.join(dir, 'other.step');
    fs.writeFileSync(part, STEP('#1=X();'));
    fs.writeFileSync(other, STEP('#9=Z();'));
    expect(await svc.write(part, Buffer.from(withBlock('#1=X();', 'a')))).toEqual({ok: false, error: 'not a file opened in TouchNC'});
    expect(svc.grant('relative/Part.STEP')).toBe('');
    expect(svc.grant(path.join(dir, 'notes.txt'))).toBe('');
    expect(svc.grant(part)).toBe(part);
    expect(svc.isAllowed(part)).toBe(true);
    expect(svc.isAllowed(path.join(dir, 'Part.cam.step'))).toBe(true);
    expect(svc.isAllowed(other)).toBe(false);
    expect(svc.isAllowed(path.join(dir, 'sub', '..', 'Part.STEP'))).toBe(true);
    expect((await svc.write(other, Buffer.from(withBlock('#9=Z();', 'a')))).ok).toBe(false);
    expect(fs.readFileSync(other, 'utf8')).toBe(STEP('#9=Z();'));
    // not a STEP file
    expect(await svc.write(part, Buffer.from('hello'))).toEqual({ok: false, error: 'not a STEP file'});
  });

  test('[R140] writes are atomic: temp file in the same folder renamed over the original, mode kept, no leftovers', async () => {
    const svc = stepFile.createStepFileService();
    const part = path.join(dir, 'Part.STEP');
    fs.writeFileSync(part, STEP('#1=X();'));
    fs.chmodSync(part, 0o640);
    svc.grant(part);
    const renames: string[][] = [];
    const realRename = fs.promises.rename;
    const spy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (a: any, b: any) => {
      renames.push([String(a), String(b)]);
      return realRename(a, b);
    });
    try {
      const res = await svc.write(part, Buffer.from(withBlock('#1=X();', 'a')));
      expect(res).toEqual({ok: true, path: part, diverted: false});
    } finally {
      spy.mockRestore();
    }
    expect(renames).toHaveLength(1);
    expect(path.dirname(renames[0][0])).toBe(dir);
    expect(renames[0][1]).toBe(part);
    expect(fs.readFileSync(part, 'utf8')).toBe(withBlock('#1=X();', 'a'));
    expect(fs.statSync(part).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(dir)).toEqual(['Part.STEP']);
    // replacing the plan of a file that already has one
    expect((await svc.write(part, Buffer.from(withBlock('#1=X();', 'b')))).ok).toBe(true);
    expect(fs.readFileSync(part, 'utf8')).toBe(withBlock('#1=X();', 'b'));
  });

  test('[E76] [R142] [C3] a file whose geometry changed on disk is not overwritten: the .cam.step sibling is written and becomes writable', async () => {
    const svc = stepFile.createStepFileService();
    const part = path.join(dir, 'Body.STEP');
    fs.writeFileSync(part, STEP('#1=REEXPORTED();'));
    svc.grant(part);
    const res = await svc.write(part, Buffer.from(withBlock('#1=X();', 'a')));
    const sib = path.join(dir, 'Body.cam.step');
    expect(res).toEqual({ok: true, path: sib, diverted: true});
    expect(fs.readFileSync(part, 'utf8')).toBe(STEP('#1=REEXPORTED();'));
    expect(fs.readFileSync(sib, 'utf8')).toBe(withBlock('#1=X();', 'a'));
    expect(svc.isGranted(sib)).toBe(true);
    // later saves to the sibling are ordinary writes
    expect(await svc.write(sib, Buffer.from(withBlock('#1=X();', 'b')))).toEqual({ok: true, path: sib, diverted: false});
    // a missing target is written anew
    fs.rmSync(part);
    expect(await svc.write(part, Buffer.from(withBlock('#1=X();', 'c')))).toEqual({ok: true, path: part, diverted: false});
  });

  test('[R137] stripCamBlock removes only the block before the final END-ISO-10303-21;', () => {
    expect(stepFile.stripCamBlock(Buffer.from(withBlock('#1=X();', 'a'))).toString()).toBe(STEP('#1=X();'));
    const kept = STEP('/* TOUCHNC-CAM v1\n{}\n*/\n#1=X();');
    expect(stepFile.stripCamBlock(Buffer.from(kept)).toString()).toBe(kept);
    expect(stepFile.stripCamBlock(new Uint8Array(Buffer.from(withBlock('#1=X();', 'a')))).toString()).toBe(STEP('#1=X();'));
  });
});
