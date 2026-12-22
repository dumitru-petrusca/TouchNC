import {planFilePath} from '../cam/camPlanDoc';
import {contentHash} from '../cam/camPlanFile';
import {sameBytes} from '../cam/stepCamBlock';
import {FSType, readSdFile, sdFileCommand, uploadSdFile} from './fs';
import {FSDialog} from './fsdialog';

/** [R267] Pick an existing directory, including the SD root. Dismissal never starts a transfer. */
export function pickSdFolder(): Promise<string | undefined> {
  return new Promise(resolve => new FSDialog(FSType.SDCard, undefined, undefined, resolve));
}

type Allowed = () => boolean;

function guard(allowed: Allowed) {
  if (!allowed()) throw new Error('SD card transfer interrupted.');
}

function validPart(name: string) {
  return name.length > 0 && name.length <= 255 && name === name.trim() && !name.startsWith('.')
      && !name.endsWith('.') && !/[\x00-\x1f\x7f<>:"/\\|?*]/.test(name);
}

function jobPaths(folder: string, fileName: string) {
  const dir = folder.endsWith('/') ? folder : folder + '/';
  const plan = planFilePath(fileName);
  if (!folder.startsWith('/') || (dir !== '/' && !dir.slice(1, -1).split('/').every(validPart))
      || !validPart(fileName) || !/\.ste?p$/i.test(fileName) || !validPart(plan)) {
    throw new Error('Invalid SD card job path.');
  }
  return {dir, stepPath: dir + fileName, planPath: dir + plan};
}

type Job = ReturnType<typeof jobPaths>;

/** A 404 alone can't distinguish a missing file from a directory or an unavailable card.
 * Check the uncached [C1] listing too, including FAT short names and case aliases. */
async function checkListing(job: Job, hasStep: boolean, hasPlan: boolean, allowed: Allowed) {
  guard(allowed);
  const {dir, stepPath, planPath} = job;
  const result = JSON.parse(await sdFileCommand(dir, 'list', 'all'));
  if (result.status !== 'Ok' || !Array.isArray(result.files)
      || (result.path !== dir && result.path !== dir.slice(0, -1))) {
    throw new Error(`Cannot verify SD folder ${dir}.`);
  }
  const key = (s: string) => s.normalize().toUpperCase();
  const step = stepPath.slice(dir.length), plan = planPath.slice(dir.length);
  // A different STEP extension on the same stem would share the sidecar.
  const stem = key(step).replace(/\.STE?P$/, '');
  const names = new Set([stem + '.STP', stem + '.STEP', key(plan)]);
  const expected = new Set<string>();
  if (hasStep) expected.add(step);
  if (hasPlan) expected.add(plan);
  for (const file of result.files) {
    if (names.has(key(file.name)) || (file.shortname && names.has(key(file.shortname)))) {
      if (!/^\d+$/.test(file.size) || !expected.delete(file.name)) {
        throw new Error(`SD card file already exists or changed: ${dir}${file.name}`);
      }
    }
  }
  if (expected.size) throw new Error(`Missing SD card file: ${dir}${[...expected][0]}`);
}

/** '' means absent, never unknown. Unlike ordinary saves, moves allow no wildcard. */
async function checkFile(path: string, expected: string | Uint8Array, allowed: Allowed) {
  guard(allowed);
  const current = await readSdFile(path);
  const matches = typeof expected === 'string' ? (current ? contentHash(current) : '') === expected
      : current && sameBytes(current, expected);
  if (!matches) throw new Error(`Cannot verify SD card file: ${path}`);
}

/** [R267] ESP3D has no atomic create-if-absent. Preflight both names before the first
 * upload, recheck before the second, and never roll back by deleting an unverified file. */
export async function createSdJob(folder: string, fileName: string, step: Uint8Array, plan: Uint8Array, allowed: Allowed) {
  const job = jobPaths(folder, fileName);
  const {stepPath, planPath} = job;
  if (!step.length || !plan.length) throw new Error('Cannot move an empty SD card job.');
  await checkListing(job, false, false, allowed);
  await checkFile(planPath, '', allowed);
  await checkFile(stepPath, '', allowed);
  guard(allowed);
  await uploadSdFile(stepPath, step);
  await checkListing(job, true, false, allowed);
  await checkFile(planPath, '', allowed);
  guard(allowed);
  await uploadSdFile(planPath, plan);
  await checkListing(job, true, true, allowed);
  await checkFile(stepPath, step, allowed);
  await checkFile(planPath, plan, allowed);
  guard(allowed);
  return {stepPath, planPath};
}

interface SdSource {
  stepPath: string
  planPath?: string
  stepKnown: string
  planKnown: string
}

/** Called only after handoff. Validate both originals before either delete and recheck
 * the second before deleting it: [C1] has neither compare-and-delete nor transactions. */
export async function removeSdJob(req: SdSource, allowed: Allowed): Promise<void> {
  const {stepPath, stepKnown, planKnown} = req;
  const start = stepPath.lastIndexOf('/') + 1;
  const job = jobPaths(stepPath.slice(0, start), stepPath.slice(start));
  const {dir, planPath} = job;
  const noPlan = planKnown === '' && req.planPath === undefined;
  if (typeof stepKnown !== 'string' || !stepKnown || typeof planKnown !== 'string' || (!noPlan && req.planPath !== planPath)) {
    throw new Error('Unknown SD card source or mismatched plan.');
  }
  const remove = async (path: string) => {
    guard(allowed);
    const reply = JSON.parse(await sdFileCommand(dir, 'delete', path.slice(start)));
    if (reply.status !== 'Ok') throw new Error(`Cannot remove ${path}: ${reply.status}`);
    await checkFile(path, '', allowed);
  };
  await checkListing(job, true, planKnown !== '', allowed);
  await checkFile(planPath, planKnown, allowed);
  await checkFile(stepPath, stepKnown, allowed);
  await remove(stepPath);
  if (planKnown !== '') {
    await checkListing(job, false, true, allowed);
    await checkFile(planPath, planKnown, allowed);
    await remove(planPath);
  }
  await checkListing(job, false, false, allowed);
}
