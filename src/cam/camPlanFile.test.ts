import {
  contentHash, DROPBOX_RETRY_MS, EXPECT_ANY, EXPECT_UNKNOWN, LocalWriteResult, matchesExpected, PlanFileIo, PlanFileSaver,
  QUIT_SD_DEADLINE_MS,
} from './camPlanFile';
import {conflictedCopyPath} from './camPlanDoc';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const planFileCjs = require('../../planFile.cjs');

const enc = (s: string) => Uint8Array.from(Buffer.from(s, 'utf8'));
const plan = (n: number) => enc(`{"format":"touchnc-plan","plan":${n}}\n`);
const OTHER = enc('{"edited":"elsewhere"}\n');

/** A fake world: local files, SD files, Dropbox, the machine state and the messages. */
function world() {
  const local = new Map<string, Uint8Array>();
  const sd = new Map<string, Uint8Array>();
  let state = 'Idle';
  const listeners = new Set<() => void>();
  const log: string[] = [];
  const localWrites: string[] = [];
  const sdWrites: string[] = [];
  let failLocal: string | undefined;
  let failSd: string | undefined;
  // Dropbox: files with their revs; an update whose rev is stale, or an add over an existing file,
  // is saved as a renamed copy ([R176])
  const dropbox = new Map<string, { bytes: Uint8Array, rev: string }>();
  const dropboxWrites: { path: string, rev?: string, signal: boolean }[] = [];
  let failDropbox: string | undefined;
  let revs = 0;
  const io: PlanFileIo = {
    writeLocal: async (path, bytes, expected): Promise<LocalWriteResult> => {
      localWrites.push(path);
      if (failLocal) return {ok: false, error: failLocal};
      // the main process' guard ([R243], planFile.cjs)
      if (!matchesExpected(local.get(path), expected)) {
        const copy = conflictedCopyPath(path);
        local.set(copy, bytes);
        return {ok: true, path: copy, diverted: true};
      }
      local.set(path, bytes);
      return {ok: true, path, diverted: false};
    },
    readSd: async path => sd.get(path),
    writeSd: async (path, bytes) => {
      sdWrites.push(path);
      if (failSd) throw new Error(failSd);
      sd.set(path, bytes);
    },
    controllerWritable: () => ['Idle', 'Alarm', 'Sleep'].includes(state),
    onControllerState: l => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    writeDropbox: async (path, bytes, rev, signal) => {
      dropboxWrites.push({path, rev, signal: !!signal});
      if (failDropbox) throw new Error(failDropbox);
      const cur = dropbox.get(path);
      const newRev = `r${++revs}`;
      if (cur && cur.rev != rev) {
        const copy = path.replace(/(\.[^./]+)$/, ' (conflicted copy)$1');
        dropbox.set(copy, {bytes, rev: newRev});
        return {path: copy, rev: newRev, conflict: true};
      }
      dropbox.set(path, {bytes, rev: newRev});
      return {path, rev: newRev, conflict: false};
    },
    warn: t => log.push(`warn: ${t}`),
    error: t => log.push(`error: ${t}`),
  };
  return {
    io, local, sd, log, localWrites, sdWrites, listeners, dropbox, dropboxWrites,
    failDropbox: (e?: string) => (failDropbox = e),
    setState(s: string) {
      state = s;
      [...listeners].forEach(l => l());
    },
    failLocal: (e?: string) => (failLocal = e),
    failSd: (e?: string) => (failSd = e),
  };
}

const flushPromises = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('saving the plan file next to the STEP file (camPlanFile.ts)', () => {
  test('[R140] [R240] a local plan file is written 2 s after the last change, once, and not again for identical content', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/Body.touchnc'}, 'Body.touchnc', {known: ''});
    s.changed(() => plan(1));
    jest.advanceTimersByTime(1500);
    s.changed(() => plan(2));
    jest.advanceTimersByTime(1999);
    await flushPromises();
    expect(w.localWrites).toEqual([]);
    expect(s.pending).toBe(true);
    jest.advanceTimersByTime(1);
    await flushPromises();
    expect(w.localWrites).toEqual(['/p/Body.touchnc']);
    expect(w.local.get('/p/Body.touchnc')).toEqual(plan(2));
    expect(s.pending).toBe(false);
    expect(s.knownContent).toBe(contentHash(plan(2)));
    // the same content again: nothing written; a change is written over our own last write
    s.changed(() => plan(2));
    await s.flush('close');
    expect(w.localWrites).toHaveLength(1);
    s.changed(() => plan(3));
    await s.flush('close');
    expect(w.local.get('/p/Body.touchnc')).toEqual(plan(3));
    expect(w.log).toEqual([]);  // no message on success
  });

  test('[R143] [R140] closing writes a pending local save at once', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/a.touchnc'}, 'a.touchnc', {known: ''});
    s.changed(() => plan(1));
    await s.flush('quit');
    expect(w.localWrites).toEqual(['/p/a.touchnc']);
    jest.advanceTimersByTime(5000);
    await flushPromises();
    expect(w.localWrites).toHaveLength(1);  // the debounce timer was cancelled
  });

  test('[E198] [R243] [M45] a local plan file changed on disk is left alone: the plan goes to the conflicted copy, later saves too, one message', async () => {
    const w = world();
    w.local.set('/p/Body.touchnc', plan(0));
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/Body.touchnc'}, 'Body.touchnc', {known: contentHash(plan(0))});
    w.local.set('/p/Body.touchnc', OTHER);  // changed by another computer
    s.changed(() => plan(1));
    await s.flush('close');
    expect(w.local.get('/p/Body.touchnc')).toEqual(OTHER);
    expect(w.local.get('/p/Body (conflicted copy).touchnc')).toEqual(plan(1));
    expect(s.target).toEqual({kind: 'local', path: '/p/Body (conflicted copy).touchnc'});
    s.changed(() => plan(2));
    await s.flush('close');
    expect(w.localWrites).toEqual(['/p/Body.touchnc', '/p/Body (conflicted copy).touchnc']);
    expect(w.local.get('/p/Body (conflicted copy).touchnc')).toEqual(plan(2));
    expect(w.log).toEqual(['warn: Body.touchnc changed on disk; CAM plan saved to Body (conflicted copy).touchnc']);
  });

  test('[R243] [R242] a plan file that could not be read at open is never replaced; one created meanwhile neither', async () => {
    const w = world();
    w.local.set('/p/Body.touchnc', OTHER);
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/Body.touchnc'}, 'Body.touchnc');  // known: unknown
    s.changed(() => plan(1));
    await s.flush('close');
    expect(w.local.get('/p/Body.touchnc')).toEqual(OTHER);
    expect(w.local.get('/p/Body (conflicted copy).touchnc')).toEqual(plan(1));

    const w2 = world();
    const s2 = new PlanFileSaver(w2.io, {kind: 'local', path: '/p/New.touchnc'}, 'New.touchnc', {known: ''});
    w2.local.set('/p/New.touchnc', OTHER);  // created by another computer after opening
    s2.changed(() => plan(1));
    await s2.flush('close');
    expect(w2.local.get('/p/New.touchnc')).toEqual(OTHER);
    // an unknown plan file that does not exist is simply written
    const w3 = world();
    const s3 = new PlanFileSaver(w3.io, {kind: 'local', path: '/p/X.touchnc'}, 'X.touchnc');
    s3.changed(() => plan(1));
    await s3.flush('close');
    expect(w3.local.get('/p/X.touchnc')).toEqual(plan(1));
    expect(matchesExpected(undefined, EXPECT_UNKNOWN)).toBe(true);
    expect(matchesExpected(OTHER, EXPECT_ANY)).toBe(true);
  });

  test('[R140] [M22] a failed local write logs once and stays pending', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/a.touchnc'}, 'a.touchnc', {known: ''});
    w.failLocal('EACCES: permission denied');
    s.changed(() => plan(1));
    await s.flush('close');
    s.changed(() => plan(2));
    await s.flush('close');
    expect(w.log).toEqual(['error: Cannot save CAM plan to a.touchnc: EACCES: permission denied']);
    expect(s.pending).toBe(true);
    w.failLocal(undefined);
    await s.flush('close');
    expect(s.pending).toBe(false);
  });

  test('[R141] an SD plan file is written only on close or generate, never by the debounce', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/Body.touchnc'}, 'Body.touchnc', {known: ''});
    s.changed(() => plan(1));
    jest.advanceTimersByTime(10_000);
    await s.flush('debounce');
    expect(w.sdWrites).toEqual([]);
    await s.flush('generate');
    expect(w.sdWrites).toEqual(['/Body.touchnc']);
    expect(w.sd.get('/Body.touchnc')).toEqual(plan(1));
    expect(s.pending).toBe(false);
  });

  test('[R141] [I1] while a job runs or is held the SD save waits, and is written once the machine is idle', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/Body.touchnc'}, 'Body.touchnc', {known: ''});
    s.changed(() => plan(1));
    for (const busy of ['Run', 'Hold', 'Jog', 'Home', 'Door0', 'Check', '']) {
      w.setState(busy);
      await s.flush('close');
      await flushPromises();
      expect(w.sdWrites).toEqual([]);
    }
    s.dispose();  // the file was closed: the waiting save still happens
    w.setState('Run');
    await flushPromises();
    expect(w.sdWrites).toEqual([]);
    w.setState('Idle');
    await flushPromises();
    expect(w.sdWrites).toEqual(['/Body.touchnc']);
    expect(w.listeners.size).toBe(0);
  });

  test('[R143] [R141] at quit a busy machine skips the SD save (still pending); an idle one gets a 10 s deadline', async () => {
    const w = world();
    w.sd.set('/Body.touchnc', plan(0));
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/Body.touchnc'}, 'Body.touchnc', {known: contentHash(plan(0))});
    s.changed(() => plan(1));
    w.setState('Run');
    await s.flush('quit');
    expect(w.sdWrites).toEqual([]);
    expect(w.listeners.size).toBe(0);
    expect(s.pending).toBe(true);

    // a hanging upload is abandoned after the deadline; the plan file stays
    w.setState('Idle');
    let aborted = false;
    w.io.writeSd = (_p, _b, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    });
    const done = s.flush('quit');
    await flushPromises();
    jest.advanceTimersByTime(QUIT_SD_DEADLINE_MS);
    await done;
    expect(aborted).toBe(true);
    expect(w.sd.get('/Body.touchnc')).toEqual(plan(0));
    expect(w.log).toEqual(['error: Cannot save CAM plan to Body.touchnc: timed out']);
    expect(s.pending).toBe(true);
  });

  test('[R243] [R141] [M45] an SD plan file changed meanwhile is left alone (plan to the conflicted copy); a missing one is written anew', async () => {
    const w = world();
    w.sd.set('/jobs/Body.touchnc', plan(0));
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/jobs/Body.touchnc'}, 'Body.touchnc', {known: contentHash(plan(0))});
    w.sd.set('/jobs/Body.touchnc', OTHER);
    s.changed(() => plan(1));
    await s.flush('close');
    expect(w.sd.get('/jobs/Body.touchnc')).toEqual(OTHER);
    expect(w.sd.get('/jobs/Body (conflicted copy).touchnc')).toEqual(plan(1));
    expect(s.target).toEqual({kind: 'sd', path: '/jobs/Body (conflicted copy).touchnc'});
    expect(w.log).toEqual(['warn: Body.touchnc changed on disk; CAM plan saved to Body (conflicted copy).touchnc']);
    // later saves update the copy (our own last write)
    s.changed(() => plan(2));
    await s.flush('close');
    expect(w.sd.get('/jobs/Body (conflicted copy).touchnc')).toEqual(plan(2));

    const w2 = world();
    const s2 = new PlanFileSaver(w2.io, {kind: 'sd', path: '/gone.touchnc'}, 'gone.touchnc', {known: ''});
    s2.changed(() => plan(1));
    await s2.flush('close');
    expect(w2.sd.get('/gone.touchnc')).toEqual(plan(1));
  });

  test('[R141] [M22] an SD upload error logs and leaves the save pending for the next close or generate', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/a.touchnc'}, 'a.touchnc', {known: ''});
    w.failSd('upload failed: HTTP 500');
    s.changed(() => plan(1));
    await s.flush('generate');
    expect(w.log).toEqual(['error: Cannot save CAM plan to a.touchnc: upload failed: HTTP 500']);
    expect(s.pending).toBe(true);
    w.failSd(undefined);
    await s.flush('close');
    expect(w.sd.get('/a.touchnc')).toEqual(plan(1));
  });

  test('[R143] a restored session with a pending SD save writes it at the next close', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/a.touchnc'}, 'a.touchnc', {known: '', pending: true, build: () => plan(7)});
    expect(s.pending).toBe(true);
    await s.flush('close');
    expect(w.sd.get('/a.touchnc')).toEqual(plan(7));
  });

  test('[R144] a plan that cannot be written next to its STEP file is never written', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'none'}, 'a.touchnc');
    s.changed(() => plan(1));
    jest.advanceTimersByTime(5000);
    await s.flush('quit');
    expect(w.localWrites).toEqual([]);
    expect(w.sdWrites).toEqual([]);
    expect(s.pending).toBe(false);
  });

  test('[R176] a Dropbox plan file is uploaded 2 s after the last change in any machine state, rev-checked, and not again for identical content', async () => {
    const w = world();
    w.dropbox.set('/CAM/Body.touchnc', {bytes: plan(0), rev: 'r0'});
    w.setState('Run');
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/Body.touchnc', rev: 'r0'}, 'Body.touchnc');
    s.changed(() => plan(1));
    jest.advanceTimersByTime(1999);
    await flushPromises();
    expect(w.dropboxWrites).toEqual([]);
    jest.advanceTimersByTime(1);
    await flushPromises();
    expect(w.dropboxWrites).toEqual([{path: '/CAM/Body.touchnc', rev: 'r0', signal: true}]);
    expect(w.dropbox.get('/CAM/Body.touchnc')).toEqual({bytes: plan(1), rev: 'r1'});
    expect(s.target).toEqual({kind: 'dropbox', path: '/CAM/Body.touchnc', rev: 'r1'});
    expect(s.pending).toBe(false);
    // the next upload uses the new rev; identical content is not uploaded
    s.changed(() => plan(2));
    await s.flush('generate');
    expect(w.dropboxWrites[1]).toMatchObject({path: '/CAM/Body.touchnc', rev: 'r1'});
    s.changed(() => plan(2));
    await s.flush('close');
    expect(w.dropboxWrites).toHaveLength(2);
    expect(w.log).toEqual([]);
  });

  test('[E114] [R176] [M24] a Dropbox plan file changed elsewhere is never overwritten: the plan goes to the renamed copy, later saves too, one message', async () => {
    const w = world();
    w.dropbox.set('/CAM/Body.touchnc', {bytes: plan(0), rev: 'r0'});
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/Body.touchnc', rev: 'r0'}, 'Body.touchnc');
    w.dropbox.set('/CAM/Body.touchnc', {bytes: OTHER, rev: 'other'});  // edited on another computer
    s.changed(() => plan(1));
    await s.flush('close');
    expect(w.dropbox.get('/CAM/Body.touchnc')).toEqual({bytes: OTHER, rev: 'other'});
    expect(w.dropbox.get('/CAM/Body (conflicted copy).touchnc')!.bytes).toEqual(plan(1));
    expect(w.log).toEqual(['warn: Body.touchnc changed in Dropbox; CAM plan saved to Body (conflicted copy).touchnc']);
    expect(s.target).toEqual({kind: 'dropbox', path: '/CAM/Body (conflicted copy).touchnc', rev: 'r1'});
    s.changed(() => plan(2));
    await s.flush('close');
    expect(w.dropboxWrites[1]).toMatchObject({path: '/CAM/Body (conflicted copy).touchnc', rev: 'r1'});
    expect(w.dropbox.get('/CAM/Body (conflicted copy).touchnc')!.bytes).toEqual(plan(2));
    expect(w.dropbox.get('/CAM/Body.touchnc')!.bytes).toEqual(OTHER);
    expect(w.log).toHaveLength(1);
  });

  test('[R176] a Dropbox plan file that did not exist is added; one created elsewhere meanwhile is kept (renamed copy)', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/New.touchnc'}, 'New.touchnc');
    s.changed(() => plan(1));
    await s.flush('close');
    expect(w.dropboxWrites[0]).toMatchObject({path: '/CAM/New.touchnc', rev: undefined});
    expect(w.dropbox.get('/CAM/New.touchnc')!.bytes).toEqual(plan(1));

    const w2 = world();
    const s2 = new PlanFileSaver(w2.io, {kind: 'dropbox', path: '/CAM/New.touchnc'}, 'New.touchnc');
    w2.dropbox.set('/CAM/New.touchnc', {bytes: OTHER, rev: 'x'});
    s2.changed(() => plan(1));
    await s2.flush('close');
    expect(w2.dropbox.get('/CAM/New.touchnc')!.bytes).toEqual(OTHER);
    expect(w2.dropbox.get('/CAM/New (conflicted copy).touchnc')!.bytes).toEqual(plan(1));
  });

  test('[R177] [M22] a failed Dropbox upload logs once, stays pending and is tried again on the next change and after 30 s', async () => {
    const w = world();
    w.dropbox.set('/CAM/a.touchnc', {bytes: plan(0), rev: 'r0'});
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/a.touchnc', rev: 'r0'}, 'a.touchnc');
    w.failDropbox('Failed to fetch');
    s.changed(() => plan(1));
    jest.advanceTimersByTime(2000);
    await flushPromises();
    expect(w.log).toEqual(['error: Cannot save CAM plan to a.touchnc: Failed to fetch']);
    expect(s.pending).toBe(true);
    s.changed(() => plan(2));  // the next change tries again (no second message)
    jest.advanceTimersByTime(2000);
    await flushPromises();
    expect(w.dropboxWrites).toHaveLength(2);
    expect(w.log).toHaveLength(1);
    w.failDropbox(undefined);
    jest.advanceTimersByTime(DROPBOX_RETRY_MS - 1);
    await flushPromises();
    expect(w.dropboxWrites).toHaveLength(2);
    jest.advanceTimersByTime(1);
    await flushPromises();
    expect(w.dropboxWrites).toHaveLength(3);
    expect(w.dropbox.get('/CAM/a.touchnc')).toEqual({bytes: plan(2), rev: 'r1'});
    expect(s.pending).toBe(false);
    // closed while failing: no retry after dispose
    w.failDropbox('offline');
    s.changed(() => plan(3));
    await s.flush('close');
    s.dispose();
    jest.advanceTimersByTime(DROPBOX_RETRY_MS * 2);
    await flushPromises();
    expect(w.dropboxWrites).toHaveLength(4);
  });

  test('[R177] a restored session with a pending Dropbox save uploads it 2 s after loading', async () => {
    const w = world();
    w.dropbox.set('/CAM/a.touchnc', {bytes: plan(0), rev: 'r0'});
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/a.touchnc', rev: 'r0'}, 'a.touchnc',
        {pending: true, build: () => plan(7)});
    expect(s.pending).toBe(true);
    jest.advanceTimersByTime(2000);
    await flushPromises();
    expect(w.dropbox.get('/CAM/a.touchnc')).toEqual({bytes: plan(7), rev: 'r1'});
  });

  test('[E206] [R252] [M51] [M54] the STEP file saver: SD only on close/generate while idle, conflicted copy <stem> (conflicted copy).<ext>, its own messages', async () => {
    const {conflictedStepPath} = require('../step/modelEdits');
    const step = (n: number) => enc(`ISO-10303-21;\nDATA;\nENDSEC;\n/* TOUCHNC-EDITS v1\n[${n}]\n*/\nEND-ISO-10303-21;\n`);
    const opts = {what: 'model edits', conflictPath: conflictedStepPath};
    const w = world();
    w.sd.set('/jobs/Body.STEP', step(0));
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/jobs/Body.STEP'}, 'Body.STEP', {known: contentHash(step(0)), ...opts});
    s.changed(() => step(1));
    jest.advanceTimersByTime(5000);
    await flushPromises();
    expect(w.sdWrites).toEqual([]);  // never by the debounce
    w.setState('Run');
    await s.flush('generate');
    expect(w.sdWrites).toEqual([]);  // never while a job runs
    w.sd.set('/jobs/Body.STEP', OTHER);  // re-exported from CAD meanwhile
    w.setState('Idle');
    await flushPromises();
    expect(w.sd.get('/jobs/Body.STEP')).toEqual(OTHER);
    expect(w.sd.get('/jobs/Body (conflicted copy).STEP')).toEqual(step(1));
    expect(w.log).toEqual(['warn: Body.STEP changed on disk; model edits saved to Body (conflicted copy).STEP']);
    w.failSd('HTTP 500');
    s.changed(() => step(2));
    await s.flush('close');
    expect(w.log[1]).toBe('error: Cannot save model edits to Body.STEP: HTTP 500');
    expect(s.pending).toBe(true);

    const w2 = world();
    w2.dropbox.set('/CAM/Body.STEP', {bytes: step(0), rev: 'old'});
    const d = new PlanFileSaver(w2.io, {kind: 'dropbox', path: '/CAM/Body.STEP', rev: 'r0'}, 'Body.STEP', opts);
    d.changed(() => step(1));
    await d.flush('close');
    expect(w2.log).toEqual(['warn: Body.STEP changed in Dropbox; model edits saved to Body (conflicted copy).STEP']);
  });

  test('[R243] the renderer and the Electron main process hash plan files the same way', () => {
    for (const b of [plan(1), OTHER, new Uint8Array(0), enc('Tête *Body*/1 Ø6')]) {
      expect(planFileCjs.contentHash(Buffer.from(b))).toBe(contentHash(b));
    }
    expect(planFileCjs.planFilePath('/a/b/Body.STEP')).toBe('/a/b/Body.touchnc');
    expect(planFileCjs.conflictedCopyPath('/a/b/Body.touchnc')).toBe('/a/b/Body (conflicted copy).touchnc');
  });
});

test('[E224] [R267] moving pauses pending saves and never recreates the old file after switching', async () => {
  const w = world();
  const saver = new PlanFileSaver(w.io, {kind: 'local', path: '/Body.touchnc'}, 'Body.touchnc', {known: ''});
  saver.changed(() => plan(1));
  await saver.pauseForMove();
  jest.advanceTimersByTime(3000);
  await saver.flush('close');
  expect(w.localWrites).toHaveLength(0);
  saver.finishMove(false);
  jest.advanceTimersByTime(2000);
  await flushPromises();
  expect(w.localWrites).toHaveLength(1);
  saver.changed(() => plan(2));
  await saver.pauseForMove();
  saver.finishMove(true);
  await saver.flush('quit');
  expect(w.localWrites).toHaveLength(1);
});
