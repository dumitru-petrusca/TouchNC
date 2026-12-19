import {sameBytes, stripCamBlock} from './stepCamBlock';

/**
 * Saving the CAM plan back into the STEP file it came from ([R140]-[R143]). One saver per opened
 * file; the file system, controller state and messages are injected (PlanFileIo) so the timing
 * rules are unit-testable.
 * - `local` (Electron, a file on this computer): written 2 s after the last change and on close,
 *   through the main process (atomic, geometry guard there).
 * - `sd` (controller SD card): written only on close and on Generate G-code, only while the machine
 *   allows it (never while a job runs or is held), with the geometry guard done here.
 * - `none` (plain browser, local file): never written (localStorage + Download instead).
 * - `dropbox` (a file in the user's Dropbox): uploaded 2 s after the last change and on close, in
 *   any machine state, rev-checked: a file changed elsewhere is never overwritten ([R176], [R177]).
 */

export type PlanFileTarget =
    | { kind: 'local', path: string }
    | { kind: 'sd', path: string }
    | { kind: 'dropbox', path: string, rev?: string }
    | { kind: 'none' };

export type LocalWriteResult = { ok: true, path: string, diverted: boolean } | { ok: false, error: string };

/** A Dropbox upload: where it was saved, its new rev, and whether the rev check failed (renamed copy). */
export type DropboxWriteResult = { path: string, rev: string, conflict: boolean };

export interface PlanFileIo {
  /** Writes a local file through Electron's main process (guard + atomic write there). */
  writeLocal(path: string, bytes: Uint8Array): Promise<LocalWriteResult>
  /** Reads an SD file; undefined when it does not exist. */
  readSd(path: string, signal?: AbortSignal): Promise<Uint8Array | undefined>
  /** Replaces (or creates) an SD file: temp upload, delete, rename ([R141]). */
  writeSd(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>
  /** Whether the controller may be written now ({machineState} `Idle`, `Alarm`, `Sleep`). */
  controllerWritable(): boolean
  /** Calls `listener` on every machine state report; returns the unsubscribe function. */
  onControllerState(listener: () => void): () => void
  /**
   * Uploads to Dropbox over `path` only when its rev is still `rev`; otherwise Dropbox keeps both
   * and saves the bytes under a new name ([R176]). Throws on network or auth errors.
   */
  writeDropbox(path: string, bytes: Uint8Array, rev: string | undefined, signal?: AbortSignal): Promise<DropboxWriteResult>
  warn(text: string): void
  error(text: string): void
}

export type FlushReason = 'debounce' | 'close' | 'generate' | 'quit';

export const LOCAL_SAVE_DEBOUNCE_MS = 2000;
export const QUIT_SD_DEADLINE_MS = 10_000;
/** A failed Dropbox upload is tried again after this long (and on every change) ([R177]). */
export const DROPBOX_RETRY_MS = 30_000;

const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/** `<dir>/<name>.cam.step` next to `<dir>/<name>.<ext>` ([R142]). */
export function camSiblingPath(p: string): string {
  const slash = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  const dot = p.lastIndexOf('.');
  const stem = dot > slash ? p.slice(0, dot) : p;
  return `${stem}.cam.step`;
}

export class PlanFileSaver {
  private readonly io: PlanFileIo
  private readonly debounceMs: number
  private currentTarget: PlanFileTarget
  private readonly fileName: string
  private readonly geometry: Uint8Array
  private build?: () => Uint8Array
  /** Bumped on every change; a save is clean when it wrote the latest generation. */
  private generation = 0
  private savedGeneration = 0
  private lastWritten?: Uint8Array
  private timer?: ReturnType<typeof setTimeout>
  private inFlight?: Promise<void>
  private waitingReason?: FlushReason
  private unsubscribe?: () => void
  private divertNotified = false
  private failing = false
  private disposed = false

  /**
   * @param geometry the loaded STEP bytes without a CAM block (for the overwrite guard)
   * @param pending a save is already pending (restored session, [R143])
   */
  constructor(io: PlanFileIo, target: PlanFileTarget, fileName: string, geometry: Uint8Array,
              opts: { pending?: boolean, build?: () => Uint8Array, debounceMs?: number } = {}) {
    this.io = io;
    this.currentTarget = target;
    this.fileName = fileName;
    this.geometry = geometry;
    this.debounceMs = opts.debounceMs ?? LOCAL_SAVE_DEBOUNCE_MS;
    if (opts.pending && opts.build) {
      this.build = opts.build;
      this.generation = 1;
      if (target.kind == 'dropbox') this.schedule(this.debounceMs);
    }
  }

  get target(): PlanFileTarget {
    return this.currentTarget;
  }

  /** Whether the latest plan is not yet in the file (for `none` targets: never pending). */
  get pending(): boolean {
    return this.currentTarget.kind != 'none' && this.generation != this.savedGeneration;
  }

  /** The plan changed; `build` returns the full STEP bytes with the plan embedded. */
  changed(build: () => Uint8Array) {
    if (this.disposed) return;
    this.build = build;
    this.generation++;
    if (this.currentTarget.kind == 'local' || this.currentTarget.kind == 'dropbox') {
      this.schedule(this.debounceMs);
    }
  }

  private schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush('debounce');
    }, ms);
  }

  /**
   * Writes the latest plan now when the target and reason allow it ([R140], [R141]): local files
   * on any reason; SD files on close/generate/quit only, and only while the controller may be
   * written (else, except at quit, it waits for a state that allows it).
   */
  flush(reason: FlushReason): Promise<void> {
    if (reason != 'debounce') {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.inFlight) {
      // one more save after the current one
      return this.inFlight.then(() => this.flush(reason));
    }
    if (!this.pending || !this.build) return Promise.resolve();
    const t = this.currentTarget;
    if (t.kind == 'local') {
      return this.run(() => this.writeLocal(t.path));
    }
    if (t.kind == 'dropbox') {
      return this.run(() => this.writeDropbox(t.path, t.rev, reason == 'quit' ? QUIT_SD_DEADLINE_MS : undefined));
    }
    if (t.kind == 'sd') {
      if (reason == 'debounce') return Promise.resolve();
      if (!this.io.controllerWritable()) {
        if (reason != 'quit') this.waitForController(reason);
        return Promise.resolve();
      }
      this.stopWaiting();
      return this.run(() => this.writeSd(t.path, reason == 'quit' ? QUIT_SD_DEADLINE_MS : undefined));
    }
    return Promise.resolve();
  }

  /** Stops timers and listeners (a pending SD save that waits for the controller keeps waiting). */
  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.waitingReason) this.disposed = true;
  }

  private run(work: () => Promise<void>): Promise<void> {
    const p = work().finally(() => {
      if (this.inFlight === p) this.inFlight = undefined;
    });
    this.inFlight = p;
    return p;
  }

  private waitForController(reason: FlushReason) {
    this.waitingReason = reason;
    if (this.unsubscribe) return;
    this.unsubscribe = this.io.onControllerState(() => {
      if (this.waitingReason && this.io.controllerWritable() && !this.inFlight) {
        const r = this.waitingReason;
        this.stopWaiting();
        void this.flush(r);
      }
    });
  }

  private stopWaiting() {
    this.waitingReason = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private snapshot(): { bytes: Uint8Array, generation: number } {
    return {bytes: this.build!(), generation: this.generation};
  }

  private saved(bytes: Uint8Array, generation: number) {
    this.lastWritten = bytes;
    this.savedGeneration = generation;
    this.failing = false;
  }

  private failed(text: string) {
    if (!this.failing) this.io.error(`Cannot save CAM plan to ${this.fileName}: ${text}`);
    this.failing = true;
  }

  private diverted(original: string, to: string) {
    if (!this.divertNotified) {
      this.io.warn(`${baseName(original)} changed on disk; CAM plan saved to ${baseName(to)}`);
    }
    this.divertNotified = true;
  }

  private async writeLocal(path: string) {
    const {bytes, generation} = this.snapshot();
    if (this.lastWritten && sameBytes(bytes, this.lastWritten)) {
      this.savedGeneration = generation;
      return;
    }
    let res: LocalWriteResult;
    try {
      res = await this.io.writeLocal(path, bytes);
    } catch (e) {
      res = {ok: false, error: e instanceof Error ? e.message : String(e)};
    }
    if (!res.ok) {
      this.failed(res.error);
      return;
    }
    if (res.diverted) {
      this.diverted(path, res.path);
      this.currentTarget = {kind: 'local', path: res.path};
    }
    this.saved(bytes, generation);
  }

  private async writeSd(path: string, deadlineMs?: number) {
    const {bytes, generation} = this.snapshot();
    if (this.lastWritten && sameBytes(bytes, this.lastWritten)) {
      this.savedGeneration = generation;
      return;
    }
    const abort = typeof AbortController != 'undefined' ? new AbortController() : undefined;
    const timer = deadlineMs != undefined ? setTimeout(() => abort?.abort(), deadlineMs) : undefined;
    try {
      // overwrite guard ([R142]): never replace a file whose geometry changed meanwhile
      const current = await this.io.readSd(path, abort?.signal);
      let dest = path;
      if (current && !sameBytes(stripCamBlock(current), this.geometry)) {
        dest = camSiblingPath(path);
        if (dest == path) {
          this.failed('the model changed on the SD card');
          return;
        }
      }
      await this.io.writeSd(dest, bytes, abort?.signal);
      if (dest != path) {
        this.diverted(path, dest);
        this.currentTarget = {kind: 'sd', path: dest};
      }
      this.saved(bytes, generation);
    } catch (e) {
      const aborted = abort?.signal.aborted;
      this.failed(aborted ? 'timed out' : e instanceof Error ? e.message : String(e));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Rev-checked Dropbox upload ([R176], [R177]): a conflict (the file changed elsewhere) leaves the
   * original alone; Dropbox saved the plan as a renamed copy, which later saves update. A network or
   * auth failure keeps the save pending and tries again later.
   */
  private async writeDropbox(path: string, rev: string | undefined, deadlineMs?: number) {
    const {bytes, generation} = this.snapshot();
    if (this.lastWritten && sameBytes(bytes, this.lastWritten)) {
      this.savedGeneration = generation;
      return;
    }
    const abort = typeof AbortController != 'undefined' ? new AbortController() : undefined;
    const timer = deadlineMs != undefined ? setTimeout(() => abort?.abort(), deadlineMs) : undefined;
    try {
      const res = await this.io.writeDropbox(path, bytes, rev, abort?.signal);
      if (res.conflict && !this.divertNotified) {
        this.io.warn(`${baseName(path)} changed in Dropbox; CAM plan saved to ${baseName(res.path)}`);
        this.divertNotified = true;
      }
      this.currentTarget = {kind: 'dropbox', path: res.path, rev: res.rev};
      this.saved(bytes, generation);
    } catch (e) {
      const aborted = abort?.signal.aborted;
      this.failed(aborted ? 'timed out' : e instanceof Error ? e.message : String(e));
      if (!this.disposed && deadlineMs == undefined) this.schedule(DROPBOX_RETRY_MS);
    } finally {
      clearTimeout(timer);
    }
  }
}
