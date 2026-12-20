'use strict';
/**
 * Electron main-process CAM plan file service ([R140], [R242], [R243], [C3], [C7]): reads and
 * writes `<stem>.touchnc` (or `<stem> (conflicted copy).touchnc`) next to a STEP file the user
 * opened. Only plan files next to registered STEP paths can be touched (`isGranted` comes from
 * stepFile.cjs); there is no general file-read or file-write IPC and the STEP file is never written.
 * Writes re-read the target first (changed since TouchNC read or wrote it -> the conflicted copy
 * instead) and are atomic (temp file in the same folder + rename).
 *
 * CommonJS so both main.js (ESM) and the Jest tests can load it.
 */
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');

const PLAN_EXT = '.touchnc';
const MAX_PLAN_BYTES = 20 * 1024 * 1024;
const EXPECT_UNKNOWN = '?';
const EXPECT_ANY = '*';

/** Same hash as contentHash in src/cam/camPlanFile.ts ([R243]). */
function contentHash(bytes) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (b + (i & 0xff)) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `h1:${bytes.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** `<dir>/<stem>.touchnc` for `<dir>/<stem>.<ext>` ([R240]). */
function planFilePath(stepPath) {
  const ext = path.extname(stepPath);
  return path.join(path.dirname(stepPath), `${path.basename(stepPath, ext)}${PLAN_EXT}`);
}

/** `<dir>/<stem> (conflicted copy).touchnc` for `<dir>/<stem>.touchnc` ([R243]). */
function conflictedCopyPath(planPath) {
  const stem = planPath.endsWith(PLAN_EXT) ? planPath.slice(0, -PLAN_EXT.length) : planPath;
  return `${stem} (conflicted copy)${PLAN_EXT}`;
}

function matchesExpected(current, expected) {
  if (expected == EXPECT_ANY) return true;
  if (expected == EXPECT_UNKNOWN || typeof expected != 'string') return current == undefined;
  return (current ? contentHash(current) : '') == expected;
}

/**
 * @param {{isGranted: (p: string) => boolean, granted: () => Iterable<string>, fs?: typeof import('fs/promises')}} opts
 */
function createPlanFileService(opts) {
  const fsp = opts.fs || fs;
  const norm = p => path.resolve(p);

  /** A plan file (or its conflicted copy) next to a registered STEP path. */
  function isAllowedPlan(p) {
    if (typeof p != 'string' || !path.isAbsolute(p) || !p.endsWith(PLAN_EXT)) return false;
    const n = norm(p);
    for (const g of opts.granted()) {
      const plan = planFilePath(g);
      if (norm(plan) == n || norm(conflictedCopyPath(plan)) == n) return true;
    }
    return false;
  }

  async function readIfExists(p) {
    try {
      return await fsp.readFile(p);
    } catch (e) {
      if (e && e.code == 'ENOENT') return undefined;
      throw e;
    }
  }

  async function atomicWrite(target, buf) {
    const dir = path.dirname(target);
    const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, target);
    } catch (e) {
      await fsp.rm(tmp, {force: true}).catch(() => {});
      throw e;
    }
  }

  /** The plan file of a registered STEP path ([R242]): `{ok, path, text}` (`text: null` = no file). */
  async function read(stepPath) {
    try {
      if (!opts.isGranted(stepPath)) return {ok: false, error: 'not a file opened in TouchNC'};
      const p = planFilePath(stepPath);
      const buf = await readIfExists(p);
      if (buf && buf.byteLength > MAX_PLAN_BYTES) return {ok: false, error: 'plan file too large'};
      return {ok: true, path: p, text: buf ? buf.toString('utf8') : null};
    } catch (e) {
      return {ok: false, error: e && e.message ? e.message : String(e)};
    }
  }

  /**
   * Writes a plan file ([R140], [R243]): when the file on disk is not what `expected` says, writes
   * the conflicted copy instead. Returns `{ok, path, diverted}` or `{ok: false, error}`.
   */
  async function write(planPath, text, expected) {
    try {
      if (!isAllowedPlan(planPath)) return {ok: false, error: 'not a plan file of a STEP file opened in TouchNC'};
      if (typeof text != 'string') return {ok: false, error: 'invalid plan'};
      const buf = Buffer.from(text, 'utf8');
      if (buf.byteLength == 0 || buf.byteLength > MAX_PLAN_BYTES) return {ok: false, error: 'invalid plan size'};
      const current = await readIfExists(planPath);
      let dest = planPath;
      let diverted = false;
      if (!matchesExpected(current, expected)) {
        dest = conflictedCopyPath(planPath);
        if (!isAllowedPlan(dest)) return {ok: false, error: 'the plan file changed on disk'};
        diverted = true;
      }
      await atomicWrite(dest, buf);
      return {ok: true, path: dest, diverted};
    } catch (e) {
      return {ok: false, error: e && e.message ? e.message : String(e)};
    }
  }

  return {read, write, isAllowedPlan};
}

module.exports = {contentHash, planFilePath, conflictedCopyPath, createPlanFileService};
