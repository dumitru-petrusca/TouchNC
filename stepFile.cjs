'use strict';
/**
 * Electron main-process STEP file service ([R137], [R140], [R240], [C3], [C7]):
 * - `stripCamBlock`: the STEP bytes without a legacy TouchNC CAM block (same rules as
 *   src/cam/stepCamBlock.ts);
 * - `createStepFileService`: registers the STEP files the user opened (picked/dropped files, read
 *   with webUtils.getPathForFile in preload.js, or a restored session). Registration only unlocks
 *   their plan files (planFile.cjs); TouchNC never writes a STEP file.
 *
 * CommonJS so both main.js (ESM) and the Jest tests can load it.
 */
const path = require('path');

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

function createStepFileService() {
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

  return {grant, isGranted, granted: () => granted.values()};
}

module.exports = {stripCamBlock, findCamBlock, createStepFileService};
