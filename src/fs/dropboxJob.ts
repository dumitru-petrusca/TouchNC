import {planFilePath} from '../cam/camPlanDoc';
import {DropboxError, isStepName, normalizeDropboxFolder} from './dropbox';
import {dropbox, DropboxDialog} from './dropboxdialog';

/** The API root is ''; only undefined means cancelled ([R267]). */
export function pickDropboxFolder(): Promise<string | undefined> {
  return new Promise(resolve => new DropboxDialog({onFolder: resolve}));
}

function checkStepPath(path: string) {
  if (!path.startsWith('/') || !isStepName(path) || /[\\\x00-\x1f]/.test(path) ||
      path.slice(1).split('/').some(part => !part || part === '.' || part === '..')) {
    throw new DropboxError(`Invalid Dropbox STEP path: ${path}`);
  }
}

async function verify(path: string, rev: string, bytes: Uint8Array) {
  const saved = await dropbox.download(path);
  if (saved.path !== path || saved.rev !== rev || saved.bytes.length !== bytes.length ||
      !bytes.every((b, i) => b === saved.bytes[i])) {
    throw new DropboxError(`Dropbox verification failed: ${path}`);
  }
}

/** Preflight both names, then use strict creates to guard against a racing writer. No source
 * changes here: a failed upload or readback may leave copies but never costs the originals. */
export async function createDropboxJob(folder: string, fileName: string, step: Uint8Array, plan: Uint8Array,
                                       allowed: () => boolean) {
  if (!allowed()) throw new DropboxError('Move no longer allowed');
  if (fileName.includes('/')) throw new DropboxError(`Invalid Dropbox file name: ${fileName}`);
  const stepPath = `${normalizeDropboxFolder(folder)}/${fileName}`;
  checkStepPath(stepPath);
  const planPath = planFilePath(stepPath);
  const existing = await Promise.all([dropbox.getMetadata(stepPath), dropbox.getMetadata(planPath)]);
  const conflict = existing.find(e => e !== undefined);
  if (conflict) throw new DropboxError(`Already exists in Dropbox: ${conflict.path}`);

  const rev = await dropbox.createFile(stepPath, step, allowed);
  const planRev = await dropbox.createFile(planPath, plan, allowed);
  await verify(stepPath, rev, step);
  await verify(planPath, planRev, plan);
  return {stepPath, planPath, rev, planRev};
}

interface DropboxSource {
  stepPath: string
  planPath?: string
  stepKnown: string
  planKnown: string
  rev?: string
  planRev?: string
}

/** Only after switching to a verified destination. Both files must still match the opened pair;
 * an absent plan must still be absent. Each deletion is conditional on the exact revision. */
export async function removeDropboxJob(req: DropboxSource, allowed: () => boolean): Promise<void> {
  if (!allowed()) throw new DropboxError('Move no longer allowed');
  const {stepPath, stepKnown, planKnown, rev, planRev} = req;
  checkStepPath(stepPath);
  const planPath = planFilePath(stepPath);
  const hasPlan = planKnown !== '';
  if (!stepKnown || !rev || (req.planPath !== undefined && req.planPath !== planPath) ||
      (hasPlan ? !planKnown || !planRev || !req.planPath : !!planRev)) {
    throw new DropboxError('Cannot confirm original Dropbox files');
  }
  const [step, plan] = await Promise.all([dropbox.getMetadata(stepPath), dropbox.getMetadata(planPath)]);
  if (!step || step.isDir || step.path !== stepPath || step.rev !== rev ||
      (hasPlan ? !plan || plan.isDir || plan.path !== planPath || plan.rev !== planRev : !!plan)) {
    throw new DropboxError('Original Dropbox files changed');
  }
  if (planRev) await dropbox.deleteFile(planPath, planRev, allowed);
  await dropbox.deleteFile(stepPath, rev, allowed);
}
