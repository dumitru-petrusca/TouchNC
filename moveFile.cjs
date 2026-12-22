'use strict';
// Electron main-process Move ([R267], [C3]). No directory or independent plan name is taken from IPC.
const fs = require('fs/promises');
const path = require('path');
const {isUint8Array} = require('util').types;
const {contentHash, planFilePath} = require('./planFile.cjs');

const MAX_STEP = 200 * 1024 * 1024;
const MAX_PLAN = 20 * 1024 * 1024;
const knownHash = value => typeof value === 'string' && /^h1:\d+:[\da-f]{16}$/.test(value);

function safeName(name) {
  // Also reject Windows streams, device paths and controls that could disguise native dialog text.
  return typeof name === 'string' && /[^.\s]\.st(e)?p$/i.test(name)
      && !/[<>:"/\\|?*\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/.test(name)
      && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./i.test(name)
      && Buffer.from(name).toString() === name;
}

function createMoveFileService({stepFiles, pickFolder, confirmRemoval, fsp = fs}) {
  // Check both identity and version again just before granting or unlinking (including rollback).
  async function unchanged(file, before) {
    const now = await fsp.lstat(file, {bigint: true});
    if (!now.isFile() || now.dev !== before.dev || now.ino !== before.ino || now.size !== before.size
        || now.ctimeNs !== before.ctimeNs || now.mtimeNs !== before.mtimeNs) {
      throw new Error(`File changed: ${file}`);
    }
  }

  async function read(file, stat, limit) {
    if (!stat.isFile() || stat.size > limit) throw new Error(`Invalid file: ${file}`);
    const {O_RDONLY, O_NOFOLLOW, O_NONBLOCK} = fs.constants;
    const bytes = await fsp.readFile(file, {flag: O_RDONLY | O_NOFOLLOW | O_NONBLOCK});
    if (bytes.length !== Number(stat.size)) throw new Error(`Incomplete read: ${file}`);
    await unchanged(file, stat);
    return bytes;
  }

  async function createLocalJob(req) {
    const created = [];
    try {
      const {fileName, step, plan} = req;
      if (!safeName(fileName) || !isUint8Array(step) || !step.length || step.length > MAX_STEP
          || !isUint8Array(plan) || !plan.length || plan.length > MAX_PLAN) throw new Error('Invalid local job');
      const model = Buffer.from(step);
      const document = Buffer.from(plan);
      const doc = JSON.parse(document.toString());
      if (!model.includes('END-ISO-10303-21;') || doc?.format !== 'touchnc-plan' || doc.stepFile !== fileName) {
        throw new Error('Invalid STEP or matching plan');
      }
      const dir = await pickFolder(fileName);
      if (!dir) return {ok: false, cancelled: true};
      if (!path.isAbsolute(dir)) throw new Error('Invalid destination');
      const stepPath = path.join(dir, fileName);
      const planPath = planFilePath(stepPath);
      for (const [file, bytes] of [[stepPath, model], [planPath, document]]) {
        const handle = await fsp.open(file, 'wx');
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          try {
            created.push({file, bytes, stat: await handle.stat({bigint: true})});
          } finally {
            await handle.close();
          }
        }
      }
      for (const {file, stat, bytes} of created) {
        if (!(await read(file, stat, bytes.length)).equals(bytes)) throw new Error(`Verification failed: ${file}`);
      }
      await unchanged(stepPath, created[0].stat);
      if (!stepFiles.grant(stepPath)) throw new Error('Cannot register new STEP file');
      return {ok: true, stepPath, planPath};
    } catch (err) {
      // Only undo our own exclusive creates, never a replacement or another writer's changes.
      let error = err.message;
      for (const {file, stat, bytes} of created) {
        try {
          const partial = await read(file, stat, bytes.length);
          if (!partial.equals(bytes.subarray(0, partial.length))) throw new Error('Changed');
          await unchanged(file, stat);
          await fsp.unlink(file);
        } catch {
          error += `; check incomplete destination: ${file}`;
        }
      }
      return {ok: false, error};
    }
  }

  async function removeLocalJob(req) {
    try {
      const {stepPath, stepKnown, planKnown} = req;
      if (!stepFiles.isGranted(stepPath) || path.resolve(stepPath) !== stepPath || !safeName(path.basename(stepPath))
          || !knownHash(stepKnown) || !(planKnown === '' || knownHash(planKnown))) throw new Error('Unknown local job');
      const planPath = planFilePath(stepPath);
      if (req.planPath !== undefined && req.planPath !== planPath) throw new Error('Not the original plan path');
      if (!await confirmRemoval(planKnown ? [stepPath, planPath] : [stepPath])) return {ok: false, error: 'Originals kept'};

      // Re-read after the prompt. Neither original is removed until both match, including known absence.
      const step = await fsp.lstat(stepPath, {bigint: true});
      if (contentHash(await read(stepPath, step, MAX_STEP)) !== stepKnown) throw new Error('Original STEP changed');
      const plan = await fsp.lstat(planPath, {bigint: true}).catch(err => {
        if (err.code !== 'ENOENT') throw err;
      });
      const bytes = plan && await read(planPath, plan, MAX_PLAN);
      if ((bytes ? contentHash(bytes) : '') !== planKnown) throw new Error('Original plan changed');
      if (plan) {
        await unchanged(stepPath, step);
        await unchanged(planPath, plan);
        await fsp.unlink(planPath);
      }
      try {
        await unchanged(stepPath, step);
        await fsp.unlink(stepPath);
      } catch (err) {
        // Two unlinks cannot be atomic. Restore the smaller file exclusively if the second failed.
        if (plan) await fsp.writeFile(planPath, bytes, {flag: 'wx', mode: Number(plan.mode) & 0o777});
        throw err;
      }
      return {ok: true};
    } catch (err) {
      return {ok: false, error: err.message};
    }
  }

  return {createLocalJob, removeLocalJob};
}

module.exports = {createMoveFileService};
