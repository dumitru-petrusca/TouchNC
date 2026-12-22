import {planFilePath} from '../../cam/camPlanDoc';
import {PlanFileSaver} from '../../cam/camPlanFile';
import {createDropboxJob, pickDropboxFolder, removeDropboxJob} from '../../fs/dropboxJob';
import {createSdJob, pickSdFolder, removeSdJob} from '../../fs/sdJob';
import type {StepSource} from '../../step/stepModel';

export interface JobPaths {
  stepPath: string
  planPath: string
  rev?: string
  planRev?: string
}

interface OriginalJob extends JobPaths {
  stepKnown: string
  planKnown: string
}

export interface LocalJobBridge {
  createLocalJob?: (job: {fileName: string, step: Uint8Array, plan: Uint8Array}) =>
    Promise<({ok: true} & JobPaths) | {ok: false, cancelled?: boolean, error?: string}>
  removeLocalJob?: (job: OriginalJob) => Promise<{ok: boolean, error?: string}>
}

/** Each transport creates a new pair, never replaces a file, and verifies both reads before
 * returning. A cancelled picker returns undefined, distinct from the Dropbox root (''). */
export async function createJob(destination: StepSource, bridge: LocalJobBridge | undefined,
    fileName: string, step: Uint8Array, plan: Uint8Array, allowed: () => boolean): Promise<JobPaths | undefined> {
  if (!allowed()) throw new Error('Move unavailable.');
  if (destination == 'local') {
    if (!bridge?.createLocalJob) throw new Error('Moving to a local folder requires Electron.');
    const result = await bridge.createLocalJob({fileName, step, plan});
    if (result.ok) return result;
    if (result.cancelled) return undefined;
    throw new Error(result.error || 'Cannot create local job.');
  }
  const folder = await (destination == 'sd' ? pickSdFolder() : pickDropboxFolder());
  if (folder == undefined) return undefined;
  if (!allowed()) throw new Error('Move interrupted before writing.');
  const create = destination == 'sd' ? createSdJob : createDropboxJob;
  return create(folder, fileName, step, plan, allowed);
}

/** Never clean up a conflicted copy, an unreadable plan, or an unverified original. [R267] */
export async function removeOriginalJob(source: StepSource, sourcePath: string | undefined,
    step: PlanFileSaver, plan: PlanFileSaver, bridge: LocalJobBridge | undefined, allowed: () => boolean) {
  const st = step.target, pt = plan.target;
  if (!allowed()) throw new Error('Source is no longer available for removal.');
  if (!sourcePath || st.kind == 'none' || pt.kind == 'none') {
    throw new Error('No permission to remove the original files.');
  }
  if (st.kind != source || pt.kind != source || st.path != sourcePath || pt.path != planFilePath(sourcePath)
      || !step.knownContent || plan.knownContent == undefined) {
    throw new Error('Original files could not be verified.');
  }
  const original: OriginalJob = {
    stepPath: st.path, planPath: pt.path, stepKnown: step.knownContent, planKnown: plan.knownContent,
    ...(st.kind == 'dropbox' ? {rev: st.rev} : {}), ...(pt.kind == 'dropbox' ? {planRev: pt.rev} : {}),
  };
  if (source == 'sd') return removeSdJob(original, allowed);
  if (source == 'dropbox') return removeDropboxJob(original, allowed);
  const result = await bridge?.removeLocalJob?.(original);
  if (!result?.ok) throw new Error(result?.error || 'Local originals kept.');
}
