import {
  camSiblingPath, DROPBOX_RETRY_MS, LocalWriteResult, PlanFileIo, PlanFileSaver, QUIT_SD_DEADLINE_MS,
} from './camPlanFile';
import {embedCamBlock} from './stepCamBlock';

const enc = (s: string) => Uint8Array.from(Buffer.from(s, 'latin1'));
const GEOMETRY = enc('ISO-10303-21;\nDATA;\n#1=X();\nENDSEC;\nEND-ISO-10303-21;\n');
const OTHER_GEOMETRY = enc('ISO-10303-21;\nDATA;\n#1=Y();\nENDSEC;\nEND-ISO-10303-21;\n');
const withPlan = (n: number) => embedCamBlock(GEOMETRY, `{"plan":${n}}`);

/** A fake world: local files, SD files, the machine state and the messages. */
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
  // Dropbox: files with their revs; an update whose rev is stale is saved as a renamed copy ([R176])
  const dropbox = new Map<string, { bytes: Uint8Array, rev: string }>();
  const dropboxWrites: { path: string, rev?: string, signal: boolean }[] = [];
  let failDropbox: string | undefined;
  let revs = 0;
  const io: PlanFileIo = {
    writeLocal: async (path, bytes): Promise<LocalWriteResult> => {
      localWrites.push(path);
      if (failLocal) return {ok: false, error: failLocal};
      // the main process' guard ([R142])
      const cur = local.get(path);
      const strip = (b: Uint8Array) => Buffer.from(b).toString('latin1').replace(/\/\* TOUCHNC-CAM v1\n.*\n\*\/\n/, '');
      if (cur && strip(cur) != strip(bytes)) {
        const sib = camSiblingPath(path);
        local.set(sib, bytes);
        return {ok: true, path: sib, diverted: true};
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

describe('saving the plan back into the STEP file (camPlanFile.ts)', () => {
  test('[R140] a local file is written 2 s after the last change, once, and not again for identical content', async () => {
    const w = world();
    w.local.set('/p/Body.STEP', GEOMETRY);
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/Body.STEP'}, 'Body.STEP', GEOMETRY);
    s.changed(() => withPlan(1));
    jest.advanceTimersByTime(1500);
    s.changed(() => withPlan(2));
    jest.advanceTimersByTime(1999);
    await flushPromises();
    expect(w.localWrites).toEqual([]);
    expect(s.pending).toBe(true);
    jest.advanceTimersByTime(1);
    await flushPromises();
    expect(w.localWrites).toEqual(['/p/Body.STEP']);
    expect(w.local.get('/p/Body.STEP')).toEqual(withPlan(2));
    expect(s.pending).toBe(false);
    // the same content again: nothing written
    s.changed(() => withPlan(2));
    await s.flush('close');
    expect(w.localWrites).toHaveLength(1);
    expect(w.log).toEqual([]);  // no message on success
  });

  test('[R143] [R140] closing writes a pending local save at once', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/a.step'}, 'a.step', GEOMETRY);
    s.changed(() => withPlan(1));
    await s.flush('quit');
    expect(w.localWrites).toEqual(['/p/a.step']);
    jest.advanceTimersByTime(5000);
    await flushPromises();
    expect(w.localWrites).toHaveLength(1);  // the debounce timer was cancelled
  });

  test('[E76] [R142] [M21] a local file re-exported with other geometry is left alone: the plan goes to <name>.cam.step, later saves too, one message', async () => {
    const w = world();
    w.local.set('/p/Body.STEP', OTHER_GEOMETRY);
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/Body.STEP'}, 'Body.STEP', GEOMETRY);
    s.changed(() => withPlan(1));
    await s.flush('close');
    expect(w.local.get('/p/Body.STEP')).toEqual(OTHER_GEOMETRY);
    expect(w.local.get('/p/Body.cam.step')).toEqual(withPlan(1));
    expect(s.target).toEqual({kind: 'local', path: '/p/Body.cam.step'});
    s.changed(() => withPlan(2));
    await s.flush('close');
    expect(w.localWrites).toEqual(['/p/Body.STEP', '/p/Body.cam.step']);
    expect(w.local.get('/p/Body.cam.step')).toEqual(withPlan(2));
    expect(w.log).toEqual(['warn: Body.STEP changed on disk; CAM plan saved to Body.cam.step']);
  });

  test('[R140] [M22] a failed local write logs once and stays pending', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'local', path: '/p/a.step'}, 'a.step', GEOMETRY);
    w.failLocal('EACCES: permission denied');
    s.changed(() => withPlan(1));
    await s.flush('close');
    s.changed(() => withPlan(2));
    await s.flush('close');
    expect(w.log).toEqual(['error: Cannot save CAM plan to a.step: EACCES: permission denied']);
    expect(s.pending).toBe(true);
    w.failLocal(undefined);
    await s.flush('close');
    expect(s.pending).toBe(false);
  });

  test('[R141] an SD file is written only on close or generate, never by the debounce', async () => {
    const w = world();
    w.sd.set('/Body.STEP', GEOMETRY);
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/Body.STEP'}, 'Body.STEP', GEOMETRY);
    s.changed(() => withPlan(1));
    jest.advanceTimersByTime(10_000);
    await s.flush('debounce');
    expect(w.sdWrites).toEqual([]);
    await s.flush('generate');
    expect(w.sdWrites).toEqual(['/Body.STEP']);
    expect(w.sd.get('/Body.STEP')).toEqual(withPlan(1));
    expect(s.pending).toBe(false);
  });

  test('[R141] [I1] while a job runs or is held the SD save waits, and is written once the machine is idle', async () => {
    const w = world();
    w.sd.set('/Body.STEP', GEOMETRY);
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/Body.STEP'}, 'Body.STEP', GEOMETRY);
    s.changed(() => withPlan(1));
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
    expect(w.sdWrites).toEqual(['/Body.STEP']);
    expect(w.listeners.size).toBe(0);
  });

  test('[R143] [R141] at quit a busy machine skips the SD save (still pending); an idle one gets a 10 s deadline', async () => {
    const w = world();
    w.sd.set('/Body.STEP', GEOMETRY);
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/Body.STEP'}, 'Body.STEP', GEOMETRY);
    s.changed(() => withPlan(1));
    w.setState('Run');
    await s.flush('quit');
    expect(w.sdWrites).toEqual([]);
    expect(w.listeners.size).toBe(0);
    expect(s.pending).toBe(true);

    // a hanging upload is abandoned after the deadline; the original stays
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
    expect(w.sd.get('/Body.STEP')).toEqual(GEOMETRY);
    expect(w.log).toEqual(['error: Cannot save CAM plan to Body.STEP: timed out']);
    expect(s.pending).toBe(true);
  });

  test('[R142] [R141] an SD file whose geometry changed is left alone (plan to <name>.cam.step); a missing one is written anew', async () => {
    const w = world();
    w.sd.set('/jobs/Body.STEP', OTHER_GEOMETRY);
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/jobs/Body.STEP'}, 'Body.STEP', GEOMETRY);
    s.changed(() => withPlan(1));
    await s.flush('close');
    expect(w.sd.get('/jobs/Body.STEP')).toEqual(OTHER_GEOMETRY);
    expect(w.sd.get('/jobs/Body.cam.step')).toEqual(withPlan(1));
    expect(s.target).toEqual({kind: 'sd', path: '/jobs/Body.cam.step'});
    expect(w.log).toEqual(['warn: Body.STEP changed on disk; CAM plan saved to Body.cam.step']);

    const w2 = world();
    const s2 = new PlanFileSaver(w2.io, {kind: 'sd', path: '/gone.step'}, 'gone.step', GEOMETRY);
    s2.changed(() => withPlan(1));
    await s2.flush('close');
    expect(w2.sd.get('/gone.step')).toEqual(withPlan(1));
  });

  test('[R141] [M22] an SD upload error logs and leaves the save pending for the next close or generate', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/a.step'}, 'a.step', GEOMETRY);
    w.failSd('upload failed: HTTP 500');
    s.changed(() => withPlan(1));
    await s.flush('generate');
    expect(w.log).toEqual(['error: Cannot save CAM plan to a.step: upload failed: HTTP 500']);
    expect(s.pending).toBe(true);
    w.failSd(undefined);
    await s.flush('close');
    expect(w.sd.get('/a.step')).toEqual(withPlan(1));
  });

  test('[R143] a restored session with a pending SD save writes it at the next close', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'sd', path: '/a.step'}, 'a.step', GEOMETRY, {pending: true, build: () => withPlan(7)});
    expect(s.pending).toBe(true);
    await s.flush('close');
    expect(w.sd.get('/a.step')).toEqual(withPlan(7));
  });

  test('[R144] a file that cannot be written back is never written', async () => {
    const w = world();
    const s = new PlanFileSaver(w.io, {kind: 'none'}, 'a.step', GEOMETRY);
    s.changed(() => withPlan(1));
    jest.advanceTimersByTime(5000);
    await s.flush('quit');
    expect(w.localWrites).toEqual([]);
    expect(w.sdWrites).toEqual([]);
    expect(s.pending).toBe(false);
  });

  test('[R176] a Dropbox file is uploaded 2 s after the last change in any machine state, rev-checked, and not again for identical content', async () => {
    const w = world();
    w.dropbox.set('/CAM/Body.STEP', {bytes: GEOMETRY, rev: 'r0'});
    w.setState('Run');
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/Body.STEP', rev: 'r0'}, 'Body.STEP', GEOMETRY);
    s.changed(() => withPlan(1));
    jest.advanceTimersByTime(1999);
    await flushPromises();
    expect(w.dropboxWrites).toEqual([]);
    jest.advanceTimersByTime(1);
    await flushPromises();
    expect(w.dropboxWrites).toEqual([{path: '/CAM/Body.STEP', rev: 'r0', signal: true}]);
    expect(w.dropbox.get('/CAM/Body.STEP')).toEqual({bytes: withPlan(1), rev: 'r1'});
    expect(s.target).toEqual({kind: 'dropbox', path: '/CAM/Body.STEP', rev: 'r1'});
    expect(s.pending).toBe(false);
    // the next upload uses the new rev; identical content is not uploaded
    s.changed(() => withPlan(2));
    await s.flush('generate');
    expect(w.dropboxWrites[1]).toMatchObject({path: '/CAM/Body.STEP', rev: 'r1'});
    s.changed(() => withPlan(2));
    await s.flush('close');
    expect(w.dropboxWrites).toHaveLength(2);
    expect(w.log).toEqual([]);
  });

  test('[E114] [R176] [M24] a Dropbox file changed elsewhere is never overwritten: the plan goes to the renamed copy, later saves too, one message', async () => {
    const w = world();
    w.dropbox.set('/CAM/Body.STEP', {bytes: GEOMETRY, rev: 'r0'});
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/Body.STEP', rev: 'r0'}, 'Body.STEP', GEOMETRY);
    w.dropbox.set('/CAM/Body.STEP', {bytes: OTHER_GEOMETRY, rev: 'other'});  // edited on another computer
    s.changed(() => withPlan(1));
    await s.flush('close');
    expect(w.dropbox.get('/CAM/Body.STEP')).toEqual({bytes: OTHER_GEOMETRY, rev: 'other'});
    expect(w.dropbox.get('/CAM/Body (conflicted copy).STEP')!.bytes).toEqual(withPlan(1));
    expect(w.log).toEqual(['warn: Body.STEP changed in Dropbox; CAM plan saved to Body (conflicted copy).STEP']);
    expect(s.target).toEqual({kind: 'dropbox', path: '/CAM/Body (conflicted copy).STEP', rev: 'r1'});
    s.changed(() => withPlan(2));
    await s.flush('close');
    expect(w.dropboxWrites[1]).toMatchObject({path: '/CAM/Body (conflicted copy).STEP', rev: 'r1'});
    expect(w.dropbox.get('/CAM/Body (conflicted copy).STEP')!.bytes).toEqual(withPlan(2));
    expect(w.dropbox.get('/CAM/Body.STEP')!.bytes).toEqual(OTHER_GEOMETRY);
    expect(w.log).toHaveLength(1);
  });

  test('[R177] [M22] a failed Dropbox upload logs once, stays pending and is tried again on the next change and after 30 s', async () => {
    const w = world();
    w.dropbox.set('/CAM/a.step', {bytes: GEOMETRY, rev: 'r0'});
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/a.step', rev: 'r0'}, 'a.step', GEOMETRY);
    w.failDropbox('Failed to fetch');
    s.changed(() => withPlan(1));
    jest.advanceTimersByTime(2000);
    await flushPromises();
    expect(w.log).toEqual(['error: Cannot save CAM plan to a.step: Failed to fetch']);
    expect(s.pending).toBe(true);
    s.changed(() => withPlan(2));  // the next change tries again (no second message)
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
    expect(w.dropbox.get('/CAM/a.step')).toEqual({bytes: withPlan(2), rev: 'r1'});
    expect(s.pending).toBe(false);
    // closed while failing: no retry after dispose
    w.failDropbox('offline');
    s.changed(() => withPlan(3));
    await s.flush('close');
    s.dispose();
    jest.advanceTimersByTime(DROPBOX_RETRY_MS * 2);
    await flushPromises();
    expect(w.dropboxWrites).toHaveLength(4);
  });

  test('[R177] a restored session with a pending Dropbox save uploads it 2 s after loading', async () => {
    const w = world();
    w.dropbox.set('/CAM/a.step', {bytes: GEOMETRY, rev: 'r0'});
    const s = new PlanFileSaver(w.io, {kind: 'dropbox', path: '/CAM/a.step', rev: 'r0'}, 'a.step', GEOMETRY,
        {pending: true, build: () => withPlan(7)});
    expect(s.pending).toBe(true);
    jest.advanceTimersByTime(2000);
    await flushPromises();
    expect(w.dropbox.get('/CAM/a.step')).toEqual({bytes: withPlan(7), rev: 'r1'});
  });

  test('[R142] <name>.cam.step sits next to the file', () => {
    expect(camSiblingPath('/a/b/Body.STEP')).toBe('/a/b/Body.cam.step');
    expect(camSiblingPath('C:\\cad\\part.stp')).toBe('C:\\cad\\part.cam.step');
    expect(camSiblingPath('/x.y/noext')).toBe('/x.y/noext.cam.step');
  });
});
