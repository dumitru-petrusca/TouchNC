'use strict';
/**
 * Electron main-process STEP file service ([R137], [R140], [R142], [C3], [C7]):
 * - `stripCamBlock`: the STEP bytes without TouchNC CAM blocks (same rules as src/cam/stepCamBlock.ts),
 *   used to compare the geometry of a file on disk with the bytes being written;
 * - `createStepFileService`: writes plans back into STEP files the user opened. Only registered
 *   paths (picked/dropped files, read with webUtils.getPathForFile in preload.js) and their
 *   `.cam.step` siblings can be written; there is no general file-write IPC. Writes re-read the
 *   target first (geometry changed on disk -> the sibling instead) and are atomic (temp file in
 *   the same folder + rename).
 *
 * CommonJS so both main.js (ESM) and the Jest tests can load it.
 */
const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');

const MARKER = Buffer.from('/* TOUCHNC-CAM v', 'latin1');
const END_TOKEN = Buffer.from('END-ISO-10303-21;', 'latin1');
const CLOSE = Buffer.from('*/', 'latin1');
const MAX_STEP_BYTES = 200 * 1024 * 1024;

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

/** `<dir>/<name>.cam.step` for `<dir>/<name>.<ext>` ([R142]). */
function camSiblingPath(p) {
  const ext = path.extname(p);
  return path.join(path.dirname(p), `${path.basename(p, ext)}.cam.step`);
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

  /** A registered path or the `.cam.step` sibling of one. */
  function isAllowed(p) {
    if (typeof p != 'string' || !path.isAbsolute(p)) return false;
    const n = norm(p);
    if (granted.has(n)) return true;
    for (const g of granted) {
      if (norm(camSiblingPath(g)) == n) return true;
    }
    return false;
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
   * Writes `bytes` (a STEP file with its CAM block) to `target` ([R140], [R142]): when the file on
   * disk has another geometry (CAM block stripped) than `bytes`, writes the `.cam.step` sibling
   * instead and registers it. Returns `{ok, path, diverted}` or `{ok: false, error}`.
   */
  async function write(target, bytes) {
    try {
      if (!isAllowed(target)) return {ok: false, error: 'not a file opened in TouchNC'};
      const buf = Buffer.from(bytes);
      if (buf.byteLength == 0 || buf.byteLength > MAX_STEP_BYTES) return {ok: false, error: 'invalid STEP size'};
      if (buf.lastIndexOf(END_TOKEN) < 0) return {ok: false, error: 'not a STEP file'};
      let current;
      try {
        current = await fsp.readFile(target);
      } catch (e) {
        if (!e || e.code != 'ENOENT') throw e;
        current = undefined;
      }
      let dest = target;
      let diverted = false;
      if (current && !stripCamBlock(current).equals(stripCamBlock(buf))) {
        dest = camSiblingPath(target);
        if (norm(dest) == norm(target)) return {ok: false, error: 'the model changed on disk'};
        diverted = true;
      }
      await atomicWrite(dest, buf);
      if (diverted) grant(dest);
      return {ok: true, path: dest, diverted};
    } catch (e) {
      return {ok: false, error: e && e.message ? e.message : String(e)};
    }
  }

  return {grant, isGranted, isAllowed, write};
}

module.exports = {stripCamBlock, findCamBlock, camSiblingPath, createStepFileService};
