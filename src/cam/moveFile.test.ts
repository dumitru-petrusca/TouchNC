import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {contentHash} from './camPlanFile';

const {createMoveFileService} = require('../../moveFile.cjs');
const {createStepFileService} = require('../../stepFile.cjs');
const {createPlanFileService} = require('../../planFile.cjs');

const fileName = 'Body.STEP';
const step = Buffer.from('ISO-10303-21;\nDATA;\nENDSEC;\n/* TOUCHNC-EDITS v1\n[]\n*/\nEND-ISO-10303-21;\n');
const plan = Buffer.from(JSON.stringify({format: 'touchnc-plan', stepFile: fileName, activeSetupName: 'Setup 2'}));
const job = {fileName, step: new Uint8Array(step), plan: new Uint8Array(plan)};

let dir: string, stepPath: string, planPath: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'touchnc-move-'));
  stepPath = path.join(dir, fileName);
  planPath = path.join(dir, 'Body.touchnc');
});
afterEach(() => fs.rm(dir, {recursive: true, force: true}));

function fixture(io = {}) {
  const stepFiles = createStepFileService();
  const pickFolder = jest.fn(async (): Promise<string | undefined> => dir);
  const confirmRemoval = jest.fn(async () => true);
  const moves = createMoveFileService({stepFiles, pickFolder, confirmRemoval, fsp: {...fs, ...io}});
  const original = {stepPath, planPath, stepKnown: contentHash(step), planKnown: contentHash(plan)};
  return {...moves, stepFiles, pickFolder, confirmRemoval, original};
}

test('[R267] [C3] exclusive local creation verifies both files before enabling future saves', async () => {
  const reads: string[] = [];
  const {createLocalJob, stepFiles} = fixture({readFile: async (file: string) => {
    expect(stepFiles.isGranted(stepPath)).toBe(false);
    reads.push(file);
    return fs.readFile(file);
  }});
  expect(await createLocalJob(job)).toEqual({ok: true, stepPath, planPath});
  expect(reads).toEqual([stepPath, planPath]);
  expect(await fs.readFile(stepPath)).toEqual(step);
  expect(await fs.readFile(planPath)).toEqual(plan);
  expect(stepFiles.isGranted(stepPath)).toBe(true);
  const plans = createPlanFileService(stepFiles);
  expect(await plans.write(planPath, '{}', contentHash(plan))).toEqual({ok: true, path: planPath, diverted: false});
});

test('[R267] [C3] invalid paths and payloads never reach the picker; cancellation creates nothing', async () => {
  const {createLocalJob, pickFolder, stepFiles} = fixture();
  for (const name of ['', '.STEP', 'Body.touchnc', '../Body.STEP', 'P/Body.STEP', 'P\\Body.STEP', 'C:Body.STEP', 'NUL.STP', 'a\n.STEP']) {
    const paired = Buffer.from(JSON.stringify({format: 'touchnc-plan', stepFile: name}));
    expect((await createLocalJob({...job, fileName: name, plan: paired})).ok).toBe(false);
  }
  expect((await createLocalJob({...job, step: Buffer.from('other')})).ok).toBe(false);
  expect((await createLocalJob({...job, fileName: 'SomewhereElse.stp'})).ok).toBe(false);
  expect(pickFolder).not.toHaveBeenCalled();
  pickFolder.mockResolvedValueOnce(undefined);
  expect(await createLocalJob(job)).toEqual({ok: false, cancelled: true});
  expect(stepFiles.isGranted(stepPath)).toBe(false);
  expect(await fs.readdir(dir)).toEqual([]);
});

test('[R267] [C3] a collision with either destination preserves it and rolls back only new files', async () => {
  const {createLocalJob, stepFiles} = fixture();
  for (const file of [stepPath, planPath]) {
    await fs.writeFile(file, 'existing');
    expect((await createLocalJob(job)).ok).toBe(false);
    expect(stepFiles.isGranted(stepPath)).toBe(false);
    expect(await fs.readdir(dir)).toEqual([path.basename(file)]);
    expect(await fs.readFile(file, 'utf8')).toBe('existing');
    await fs.unlink(file);
  }
});

test('[R267] [C3] failed byte verification never grants the STEP and keeps external replacements', async () => {
  let firstRead = true;
  const {createLocalJob, stepFiles} = fixture({readFile: async (file: string) => {
    if (file === planPath && firstRead) {
      firstRead = false;
      await fs.writeFile(stepPath, 'external edit');
      return Buffer.alloc(plan.length);
    }
    return fs.readFile(file);
  }});
  expect((await createLocalJob(job)).ok).toBe(false);
  expect(stepFiles.isGranted(stepPath)).toBe(false);
  expect(await fs.readFile(stepPath, 'utf8')).toBe('external edit');
  expect(await fs.readdir(dir)).toEqual([fileName]);
});

test('[E224] [R267] [C3] original STEP and matching plan require explicit permission and unchanged hashes', async () => {
  const {removeLocalJob, stepFiles, confirmRemoval, original} = fixture();
  await fs.writeFile(stepPath, step);
  await fs.writeFile(planPath, plan);
  expect((await removeLocalJob(original)).ok).toBe(false);
  stepFiles.grant(stepPath);
  for (const bad of ['*', '?', undefined]) {
    expect((await removeLocalJob({...original, planKnown: bad})).ok).toBe(false);
    expect((await removeLocalJob({...original, stepKnown: bad})).ok).toBe(false);
  }
  const alias = `${dir}${path.sep}child${path.sep}..${path.sep}${fileName}`;
  expect((await removeLocalJob({...original, stepPath: alias})).ok).toBe(false);
  const other = path.join(dir, 'Body (conflicted copy).touchnc');
  await fs.writeFile(other, plan);
  expect((await removeLocalJob({...original, planPath: other})).ok).toBe(false);
  expect(confirmRemoval).not.toHaveBeenCalled();
  confirmRemoval.mockResolvedValueOnce(false);
  expect(await removeLocalJob(original)).toEqual({ok: false, error: 'Originals kept'});
  expect(await fs.readFile(stepPath)).toEqual(step);
  expect(await fs.readFile(planPath)).toEqual(plan);
  expect(await removeLocalJob(original)).toEqual({ok: true});
  expect(confirmRemoval).toHaveBeenCalledWith([stepPath, planPath]);
  expect(await fs.readdir(dir)).toEqual([path.basename(other)]);
});

test('[R267] [C3] either changed or missing source blocks removal of the other, even during confirmation', async () => {
  const {removeLocalJob, stepFiles, confirmRemoval, original} = fixture();
  stepFiles.grant(stepPath);
  for (const file of [stepPath, planPath]) {
    await fs.writeFile(stepPath, step);
    await fs.writeFile(planPath, plan);
    confirmRemoval.mockImplementationOnce(async () => { await fs.writeFile(file, 'edited'); return true; });
    expect((await removeLocalJob(original)).ok).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe('edited');
    await fs.unlink(file);
    expect((await removeLocalJob(original)).ok).toBe(false);
    expect(await fs.readdir(dir)).toEqual([path.basename(file === stepPath ? planPath : stepPath)]);
  }
});

test('[R267] [C3] no original plan means only the STEP, and only if the plan is still absent', async () => {
  const {removeLocalJob, stepFiles, original} = fixture();
  stepFiles.grant(stepPath);
  await fs.writeFile(stepPath, step);
  await fs.writeFile(planPath, 'later');
  const req = {...original, planPath: undefined, planKnown: ''};
  expect((await removeLocalJob(req)).ok).toBe(false);
  expect(await fs.readFile(planPath, 'utf8')).toBe('later');
  await fs.unlink(planPath);
  expect(await removeLocalJob(req)).toEqual({ok: true});
  expect(await fs.readdir(dir)).toEqual([]);
});

test('[R267] [C3] cleanup refuses non-regular originals and symlinks even to matching bytes', async () => {
  const {removeLocalJob, stepFiles, original} = fixture();
  stepFiles.grant(stepPath);
  await fs.writeFile(stepPath, step);
  await fs.mkdir(planPath);
  expect((await removeLocalJob(original)).ok).toBe(false);
  if (process.platform !== 'win32') {
    await fs.rmdir(planPath);
    const other = path.join(dir, 'other');
    await fs.writeFile(other, plan);
    await fs.symlink(other, planPath);
    expect((await removeLocalJob(original)).ok).toBe(false);
    expect(await fs.readlink(planPath)).toBe(other);
  }
  expect(await fs.readFile(stepPath)).toEqual(step);
});

test('[R267] [C3] failure removing the second original restores the first without overwriting', async () => {
  const {removeLocalJob, stepFiles, original} = fixture({unlink: async (file: string) => {
    if (file === stepPath) throw new Error('permission denied');
    await fs.unlink(file);
  }});
  stepFiles.grant(stepPath);
  await fs.writeFile(stepPath, step);
  await fs.writeFile(planPath, plan);
  expect((await removeLocalJob(original)).ok).toBe(false);
  expect(await fs.readFile(stepPath)).toEqual(step);
  expect(await fs.readFile(planPath)).toEqual(plan);
});
