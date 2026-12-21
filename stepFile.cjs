'use strict';
/**
 * Electron main-process STEP file service ([R137], [R140], [R240], [C3], [C7]):
 * - `stripCamBlock`: the STEP bytes without a legacy TouchNC CAM block (same rules as
 *   src/cam/stepCamBlock.ts);
 * - `stripEditsBlock`: the STEP bytes without the TouchNC model edit block (same rules as
 *   src/step/modelEdits.ts, [R252]);
 * - `createStepFileService`: registers the STEP files the user opened (picked/dropped files, read
 *   with webUtils.getPathForFile in preload.js, or a restored session). Registration unlocks their
 *   plan files (planFile.cjs) and the STEP file itself only for its model edit block (`write`):
 *   bytes that differ from the file on disk in anything but that block go to the conflicted copy.
 *
 * CommonJS so both main.js (ESM) and the Jest tests can load it.
 */
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const {contentHash} = require('./planFile.cjs');

const MAX_STEP_BYTES = 200 * 1024 * 1024;
const EXPECT_UNKNOWN = '?';
const EXPECT_ANY = '*';
const EDITS_MARKER = Buffer.from('/* TOUCHNC-EDITS v', 'latin1');
const ENDSEC = Buffer.from('ENDSEC;', 'latin1');

const MARKER = Buffer.from('/* TOUCHNC-CAM v', 'latin1');
const END_TOKEN = Buffer.from('END-ISO-10303-21;', 'latin1');
const CLOSE = Buffer.from('*/', 'latin1');

/** [start, end) of the CAM block ending right before the final END-ISO-10303-21;, or undefined. */
function findCamBlock(buf) {
  const endIso = buf.lastIndexOf(END_TOKEN);
  if (endIso < 0) return undefined;
  let p = endIso;
  while (p > 0 && (buf[p - 1] == 13 || buf[p - 1] == 10)) p--;
  if (p < 2 || buf[p - 2] != 0x2a || buf[p - 1] != 0x2f) return undefined;
  const closeAt = p - 2;
  const start = closeAt - MARKER.length >= 0 ? buf.lastIndexOf(MARKER, closeAt - MARKER.length) : -1;
  if (start < 0) return undefined;
  if (buf.indexOf(CLOSE, start + 2) != closeAt) return undefined;
  return {start, end: endIso};
}

/** The STEP bytes with every CAM block removed ([R137]). */
function stripCamBlock(bytes) {
  let buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes);
  for (let loc = findCamBlock(buf); loc; loc = findCamBlock(buf)) {
    buf = Buffer.concat([buf.subarray(0, loc.start), buf.subarray(loc.end)]);
  }
  return buf;
}

/** [start, end) of the model edit block after the last ENDSEC; ([R252], [C7]), or undefined. */
function findEditsBlock(buf) {
  const endIso = buf.lastIndexOf(END_TOKEN);
  if (endIso < 0) return undefined;
  const endsec = endIso - ENDSEC.length >= 0 ? buf.lastIndexOf(ENDSEC, endIso - ENDSEC.length) : -1;
  const start = buf.indexOf(EDITS_MARKER, endsec < 0 ? 0 : endsec);
  if (start < 0 || start > endIso) return undefined;
  const close = buf.indexOf(CLOSE, start + 2);
  if (close < 0 || close > endIso) return undefined;
  let end = close + 2;
  if (buf[end] == 13) end++;
  if (buf[end] == 10) end++;
  return {start, end};
}

/** The STEP bytes without the model edit block ([R252]). */
function stripEditsBlock(bytes) {
  let buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes);
  for (let loc = findEditsBlock(buf); loc; loc = findEditsBlock(buf)) {
    buf = Buffer.concat([buf.subarray(0, loc.start), buf.subarray(loc.end)]);
  }
  return buf;
}

/** `<dir>/<stem> (conflicted copy).<ext>` for `<dir>/<stem>.<ext>` ([R252]). */
function conflictedStepPath(p) {
  const ext = path.extname(p);
  return path.join(path.dirname(p), `${path.basename(p, ext)} (conflicted copy)${ext}`);
}

function matchesExpected(current, expected) {
  if (expected == EXPECT_ANY) return true;
  if (expected == EXPECT_UNKNOWN || typeof expected != 'string') return current == undefined;
  return (current ? contentHash(current) : '') == expected;
}

/**
 * @param {{fs?: typeof import('fs/promises')}} [opts]
 */
function createStepFileService(opts = {}) {
  const fsp = opts.fs || fs;
  const granted = new Set();

  const norm = p => path.resolve(p);

  /** Registers a path the user opened (absolute paths of .step/.stp files only). */
  function grant(p) {
    if (typeof p != 'string' || !p || !path.isAbsolute(p) || !/\.(step|stp)$/i.test(p)) return '';
    granted.add(norm(p));
    return p;
  }

  function isGranted(p) {
    return typeof p == 'string' && path.isAbsolute(p) && granted.has(norm(p));
  }

  /** A registered STEP path or the conflicted copy of one ([R252]). */
  function isAllowedStep(p) {
    if (typeof p != 'string' || !path.isAbsolute(p)) return false;
    const n = norm(p);
    if (granted.has(n)) return true;
    for (const g of granted) {
      if (norm(conflictedStepPath(g)) == n) return true;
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
    let mode;
    try {
      mode = (await fsp.stat(target)).mode & 0o777;
    } catch {
      mode = undefined;
    }
    try {
      await fsp.writeFile(tmp, buf, mode != undefined ? {mode} : undefined);
      await fsp.rename(tmp, target);
    } catch (e) {
      await fsp.rm(tmp, {force: true}).catch(() => {});
      throw e;
    }
  }

  /**
   * Writes a STEP file whose model edit block changed ([R252], [C3]): only a registered path or its
   * conflicted copy. When the file on disk is not what `expected` says (a content hash, `''` = no
   * file, `'?'` = unknown, `'*'` = any), or differs from `bytes` in anything but the edit block, the
   * conflicted copy is written instead. Returns `{ok, path, diverted}` or `{ok: false, error}`.
   */
  async function write(target, bytes, expected) {
    try {
      if (!isAllowedStep(target)) return {ok: false, error: 'not a STEP file opened in TouchNC'};
      if (!bytes || typeof bytes.byteLength != 'number') return {ok: false, error: 'invalid STEP data'};
      const buf = Buffer.from(bytes.buffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes);
      if (buf.byteLength == 0 || buf.byteLength > MAX_STEP_BYTES) return {ok: false, error: 'invalid STEP size'};
      if (buf.lastIndexOf(END_TOKEN) < 0) return {ok: false, error: 'not a STEP file'};
      const current = await readIfExists(target);
      let dest = target;
      let diverted = false;
      const sameModel = current != undefined && stripEditsBlock(current).equals(stripEditsBlock(buf));
      if (!matchesExpected(current, expected) || (current != undefined && !sameModel)) {
        dest = conflictedStepPath(target);
        if (norm(dest) == norm(target) || !isAllowedStep(dest)) return {ok: false, error: 'the STEP file changed on disk'};
        diverted = true;
      }
      await atomicWrite(dest, buf);
      return {ok: true, path: dest, diverted};
    } catch (e) {
      return {ok: false, error: e && e.message ? e.message : String(e)};
    }
  }

  return {grant, isGranted, isAllowedStep, granted: () => granted.values(), write};
}

module.exports = {stripCamBlock, findCamBlock, stripEditsBlock, conflictedStepPath, createStepFileService};
