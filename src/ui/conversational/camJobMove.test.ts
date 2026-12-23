jest.mock('../../fs/dropboxJob', () => ({
  pickDropboxFolder: jest.fn(),
  createDropboxJob: jest.fn(),
  removeDropboxJob: jest.fn(),
}));
jest.mock('../../fs/sdJob', () => ({
  pickSdFolder: jest.fn(),
  createSdJob: jest.fn(),
  removeSdJob: jest.fn(),
}));

import {createDropboxJob, pickDropboxFolder, removeDropboxJob} from '../../fs/dropboxJob';
import {createSdJob, pickSdFolder, removeSdJob} from '../../fs/sdJob';
import type {PlanFileSaver, PlanFileTarget} from '../../cam/camPlanFile';
import {createJob, LocalJobBridge, removeOriginalJob} from './camJobMove';

const STEP = new Uint8Array([1, 2, 3]);
const PLAN = new Uint8Array([4, 5, 6]);

function fakeSaver(target: PlanFileTarget, knownContent?: string): PlanFileSaver {
  return {target, knownContent} as unknown as PlanFileSaver;
}

describe('[R267] camJobMove', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('createJob', () => {
    test('rejects immediately when allowed() returns false', async () => {
      await expect(createJob('local', undefined, 'part.step', STEP, PLAN, () => false))
          .rejects.toThrow('Move unavailable.');
      expect(pickSdFolder).not.toHaveBeenCalled();
      expect(pickDropboxFolder).not.toHaveBeenCalled();
    });

    test('local: requires Electron bridge, handles ok, cancelled, and error responses', async () => {
      await expect(createJob('local', undefined, 'part.step', STEP, PLAN, () => true))
          .rejects.toThrow('Moving to a local folder requires Electron.');
      await expect(createJob('local', {}, 'part.step', STEP, PLAN, () => true))
          .rejects.toThrow('Moving to a local folder requires Electron.');

      const okBridge: LocalJobBridge = {
        createLocalJob: jest.fn(async () => ({ok: true as const, stepPath: '/tmp/part.step', planPath: '/tmp/part.touchnc'})),
      };
      await expect(createJob('local', okBridge, 'part.step', STEP, PLAN, () => true))
          .resolves.toEqual({ok: true, stepPath: '/tmp/part.step', planPath: '/tmp/part.touchnc'});
      expect(okBridge.createLocalJob).toHaveBeenCalledWith({fileName: 'part.step', step: STEP, plan: PLAN});

      const cancelBridge: LocalJobBridge = {
        createLocalJob: jest.fn(async () => ({ok: false as const, cancelled: true})),
      };
      await expect(createJob('local', cancelBridge, 'part.step', STEP, PLAN, () => true))
          .resolves.toBeUndefined();

      const customErrBridge: LocalJobBridge = {
        createLocalJob: jest.fn(async () => ({ok: false as const, error: 'Disk full.'})),
      };
      await expect(createJob('local', customErrBridge, 'part.step', STEP, PLAN, () => true))
          .rejects.toThrow('Disk full.');

      const defaultErrBridge: LocalJobBridge = {
        createLocalJob: jest.fn(async () => ({ok: false as const})),
      };
      await expect(createJob('local', defaultErrBridge, 'part.step', STEP, PLAN, () => true))
          .rejects.toThrow('Cannot create local job.');
    });

    test('sd: creates in picked folder, returns undefined on cancel, and guards interruption after picker', async () => {
      (pickSdFolder as jest.Mock).mockResolvedValueOnce(undefined);
      await expect(createJob('sd', undefined, 'part.step', STEP, PLAN, () => true))
          .resolves.toBeUndefined();
      expect(createSdJob).not.toHaveBeenCalled();

      let allow = true;
      (pickSdFolder as jest.Mock).mockImplementationOnce(async () => {
        allow = false;
        return '/jobs';
      });
      await expect(createJob('sd', undefined, 'part.step', STEP, PLAN, () => allow))
          .rejects.toThrow('Move interrupted before writing.');
      expect(createSdJob).not.toHaveBeenCalled();

      const allowed = () => true;
      (pickSdFolder as jest.Mock).mockResolvedValueOnce('/jobs');
      (createSdJob as jest.Mock).mockResolvedValueOnce({stepPath: '/jobs/part.step', planPath: '/jobs/part.touchnc'});
      await expect(createJob('sd', undefined, 'part.step', STEP, PLAN, allowed))
          .resolves.toEqual({stepPath: '/jobs/part.step', planPath: '/jobs/part.touchnc'});
      expect(createSdJob).toHaveBeenCalledWith('/jobs', 'part.step', STEP, PLAN, allowed);
    });

    test('dropbox: treats empty string root folder as valid and distinct from undefined cancel', async () => {
      (pickDropboxFolder as jest.Mock).mockResolvedValueOnce(undefined);
      await expect(createJob('dropbox', undefined, 'part.step', STEP, PLAN, () => true))
          .resolves.toBeUndefined();
      expect(createDropboxJob).not.toHaveBeenCalled();

      const allowed = () => true;
      (pickDropboxFolder as jest.Mock).mockResolvedValueOnce('');
      (createDropboxJob as jest.Mock).mockResolvedValueOnce({
        stepPath: '/part.step', planPath: '/part.touchnc', rev: 'r1', planRev: 'r2',
      });
      await expect(createJob('dropbox', undefined, 'part.step', STEP, PLAN, allowed))
          .resolves.toEqual({stepPath: '/part.step', planPath: '/part.touchnc', rev: 'r1', planRev: 'r2'});
      expect(createDropboxJob).toHaveBeenCalledWith('', 'part.step', STEP, PLAN, allowed);
    });
  });

  describe('removeOriginalJob', () => {
    test('rejects when not allowed, unpermitted, or unverified', async () => {
      const sdStep = fakeSaver({kind: 'sd', path: '/a.step'}, 'h1');
      const sdPlan = fakeSaver({kind: 'sd', path: '/a.touchnc'}, 'h2');

      await expect(removeOriginalJob('sd', '/a.step', sdStep, sdPlan, undefined, () => false))
          .rejects.toThrow('Source is no longer available for removal.');

      await expect(removeOriginalJob('sd', undefined, sdStep, sdPlan, undefined, () => true))
          .rejects.toThrow('No permission to remove the original files.');
      await expect(removeOriginalJob('sd', '/a.step', fakeSaver({kind: 'none'}, 'h1'), sdPlan, undefined, () => true))
          .rejects.toThrow('No permission to remove the original files.');
      await expect(removeOriginalJob('sd', '/a.step', sdStep, fakeSaver({kind: 'none'}, 'h2'), undefined, () => true))
          .rejects.toThrow('No permission to remove the original files.');

      // Target kind mismatch
      await expect(removeOriginalJob('local', '/a.step', sdStep, sdPlan, undefined, () => true))
          .rejects.toThrow('Original files could not be verified.');
      // Plan kind mismatch
      await expect(removeOriginalJob('sd', '/a.step', sdStep, fakeSaver({kind: 'local', path: '/a.touchnc'}, 'h2'), undefined, () => true))
          .rejects.toThrow('Original files could not be verified.');
      // Step path mismatch
      await expect(removeOriginalJob('sd', '/b.step', sdStep, sdPlan, undefined, () => true))
          .rejects.toThrow('Original files could not be verified.');
      // Plan path mismatch (e.g. conflicted copy)
      await expect(removeOriginalJob('sd', '/a.step', sdStep, fakeSaver({kind: 'sd', path: '/a.conflict.touchnc'}, 'h2'), undefined, () => true))
          .rejects.toThrow('Original files could not be verified.');
      // Missing step knownContent
      await expect(removeOriginalJob('sd', '/a.step', fakeSaver({kind: 'sd', path: '/a.step'}, ''), sdPlan, undefined, () => true))
          .rejects.toThrow('Original files could not be verified.');
      // Undefined plan knownContent
      await expect(removeOriginalJob('sd', '/a.step', sdStep, fakeSaver({kind: 'sd', path: '/a.touchnc'}, undefined), undefined, () => true))
          .rejects.toThrow('Original files could not be verified.');
    });

    test('removes verified SD original (including empty planKnown when no plan existed)', async () => {
      const allowed = () => true;
      const sdStep = fakeSaver({kind: 'sd', path: '/jobs/a.step'}, 'step-hash');
      const sdPlan = fakeSaver({kind: 'sd', path: '/jobs/a.touchnc'}, '');
      (removeSdJob as jest.Mock).mockResolvedValueOnce(undefined);

      await removeOriginalJob('sd', '/jobs/a.step', sdStep, sdPlan, undefined, allowed);
      expect(removeSdJob).toHaveBeenCalledWith({
        stepPath: '/jobs/a.step',
        planPath: '/jobs/a.touchnc',
        stepKnown: 'step-hash',
        planKnown: '',
      }, allowed);
    });

    test('removes verified Dropbox original with both revs', async () => {
      const allowed = () => true;
      const dbStep = fakeSaver({kind: 'dropbox', path: '/cam/a.step', rev: 'rev-s'}, 'sh');
      const dbPlan = fakeSaver({kind: 'dropbox', path: '/cam/a.touchnc', rev: 'rev-p'}, 'ph');
      (removeDropboxJob as jest.Mock).mockResolvedValueOnce(undefined);

      await removeOriginalJob('dropbox', '/cam/a.step', dbStep, dbPlan, undefined, allowed);
      expect(removeDropboxJob).toHaveBeenCalledWith({
        stepPath: '/cam/a.step',
        planPath: '/cam/a.touchnc',
        stepKnown: 'sh',
        planKnown: 'ph',
        rev: 'rev-s',
        planRev: 'rev-p',
      }, allowed);
    });

    test('removes verified local original via Electron bridge and surfaces errors', async () => {
      const locStep = fakeSaver({kind: 'local', path: '/tmp/a.step'}, 'sh');
      const locPlan = fakeSaver({kind: 'local', path: '/tmp/a.touchnc'}, 'ph');

      const okBridge: LocalJobBridge = {removeLocalJob: jest.fn(async () => ({ok: true}))};
      await expect(removeOriginalJob('local', '/tmp/a.step', locStep, locPlan, okBridge, () => true))
          .resolves.toBeUndefined();
      expect(okBridge.removeLocalJob).toHaveBeenCalledWith({
        stepPath: '/tmp/a.step',
        planPath: '/tmp/a.touchnc',
        stepKnown: 'sh',
        planKnown: 'ph',
      });

      const errBridge: LocalJobBridge = {removeLocalJob: jest.fn(async () => ({ok: false, error: 'File changed.'}))};
      await expect(removeOriginalJob('local', '/tmp/a.step', locStep, locPlan, errBridge, () => true))
          .rejects.toThrow('File changed.');

      await expect(removeOriginalJob('local', '/tmp/a.step', locStep, locPlan, undefined, () => true))
          .rejects.toThrow('Local originals kept.');
    });
  });
});
