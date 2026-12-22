import {dropbox} from './dropboxdialog';
import {createDropboxJob, removeDropboxJob} from './dropboxJob';

const step = new Uint8Array([0, 10, 255]);
const plan = new Uint8Array([1, 2, 3]);
const stepPath = '/CAM/Body.STEP';
const planPath = '/CAM/Body.touchnc';
const pair = {stepPath, planPath, rev: 's1', planRev: 'p1'};
const source = {...pair, stepKnown: 'step-hash', planKnown: 'plan-hash'};
const stepFile = {path: stepPath, name: 'Body.STEP', rev: 's1', isDir: false, size: 3};
const planFile = {path: planPath, name: 'Body.touchnc', rev: 'p1', isDir: false, size: 3};
const allowed = () => true;
const create = () => createDropboxJob('/CAM', 'Body.STEP', step, plan, allowed);

beforeEach(() => {
  jest.spyOn(dropbox, 'getMetadata').mockResolvedValue(undefined);
  jest.spyOn(dropbox, 'createFile').mockImplementation(async path => path === stepPath ? 's1' : 'p1');
  jest.spyOn(dropbox, 'download').mockImplementation(async path => path === stepPath
      ? {...stepFile, bytes: step.slice()} : {...planFile, bytes: plan.slice()});
  jest.spyOn(dropbox, 'deleteFile').mockResolvedValue();
});
afterEach(() => jest.restoreAllMocks());

test('[E224] [R267] returns both paths and revisions only after readback of the pair', async () => {
  expect(await create()).toEqual(pair);
  expect(dropbox.createFile).toHaveBeenCalledWith(stepPath, step, allowed);
  expect(dropbox.createFile).toHaveBeenCalledWith(planPath, plan, allowed);
  expect(dropbox.download).toHaveBeenCalledWith(stepPath);
  expect(dropbox.download).toHaveBeenCalledWith(planPath);
});

test('[R267] refuses a preexisting plan before creating the STEP; a late conflict never deletes files', async () => {
  jest.mocked(dropbox.getMetadata).mockResolvedValueOnce(undefined).mockResolvedValueOnce(planFile);
  await expect(create()).rejects.toThrow(planPath);
  expect(dropbox.createFile).not.toHaveBeenCalled();
  jest.mocked(dropbox.createFile).mockResolvedValueOnce('s1').mockRejectedValueOnce(new Error('conflict'));
  await expect(create()).rejects.toThrow('conflict');
  expect(dropbox.deleteFile).not.toHaveBeenCalled();
});

test('[R267] refuses changed bytes, path or revision during readback', async () => {
  const read = jest.mocked(dropbox.download);
  read.mockResolvedValueOnce({...stepFile, bytes: new Uint8Array([0, 11, 255])});
  await expect(create()).rejects.toThrow(stepPath);
  for (const change of [{bytes: plan.slice(0, 2)}, {rev: 'p2'}, {path: '/CAM/other.touchnc'}]) {
    read.mockResolvedValueOnce({...stepFile, bytes: step}).mockResolvedValueOnce({...planFile, bytes: plan, ...change});
    await expect(create()).rejects.toThrow(planPath);
  }
  expect(dropbox.deleteFile).not.toHaveBeenCalled();
});

test('[R267] rejects unknown or changed sources, including newly appeared plans, before either delete', async () => {
  for (const change of [{rev: undefined}, {planRev: undefined}, {planPath: '/elsewhere.touchnc'}, {stepKnown: ''}]) {
    await expect(removeDropboxJob({...source, ...change}, allowed)).rejects.toThrow();
  }
  expect(dropbox.getMetadata).not.toHaveBeenCalled();
  const metadata = jest.mocked(dropbox.getMetadata);
  for (const change of [{rev: 'p2'}, {isDir: true}, {path: '/CAM/other.touchnc'}]) {
    metadata.mockResolvedValueOnce(stepFile).mockResolvedValueOnce({...planFile, ...change});
    await expect(removeDropboxJob(source, allowed)).rejects.toThrow();
  }
  metadata.mockResolvedValueOnce(stepFile).mockResolvedValueOnce(planFile);
  await expect(removeDropboxJob({...source, planKnown: '', planRev: undefined}, allowed)).rejects.toThrow();
  expect(dropbox.deleteFile).not.toHaveBeenCalled();
});

test('[R267] only removes unchanged originals and never deletes an absent plan', async () => {
  const metadata = jest.mocked(dropbox.getMetadata);
  metadata.mockResolvedValueOnce(stepFile).mockResolvedValueOnce(undefined);
  await removeDropboxJob({...source, planKnown: '', planRev: undefined, planPath: undefined}, allowed);
  expect(dropbox.deleteFile).toHaveBeenCalledTimes(1);
  expect(dropbox.deleteFile).toHaveBeenCalledWith(stepPath, 's1', allowed);
  metadata.mockResolvedValueOnce(stepFile).mockResolvedValueOnce(planFile);
  await removeDropboxJob(source, allowed);
  expect(dropbox.deleteFile).toHaveBeenCalledTimes(3);
  expect(dropbox.deleteFile).toHaveBeenCalledWith(planPath, 'p1', allowed);
});

test('[R267] [I1] a locked job never starts transfer or removal', async () => {
  await expect(createDropboxJob('', 'Body.STEP', step, plan, () => false)).rejects.toThrow();
  await expect(removeDropboxJob(source, () => false)).rejects.toThrow();
  expect(dropbox.getMetadata).not.toHaveBeenCalled();
  expect(dropbox.createFile).not.toHaveBeenCalled();
  expect(dropbox.deleteFile).not.toHaveBeenCalled();
});

test('[R267] a revision conflict during cleanup stops further deletions', async () => {
  jest.mocked(dropbox.getMetadata).mockResolvedValueOnce(stepFile).mockResolvedValueOnce(planFile);
  jest.mocked(dropbox.deleteFile).mockRejectedValueOnce(new Error('conflict'));
  await expect(removeDropboxJob(source, allowed)).rejects.toThrow('conflict');
  expect(dropbox.deleteFile).toHaveBeenCalledTimes(1);
});
