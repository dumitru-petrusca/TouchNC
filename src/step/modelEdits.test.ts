import * as fs from 'fs';
import * as path from 'path';
import {
  conflictedStepPath, describeEdit, editCountLabel, EDITS_BLOCK_VERSION, editTarget, editTargetForSelection,
  engineEdits, formatEditFaces, ModelEdit, readModelEdits, stripEditsBlock, withEdit, withoutEdit, writeModelEdits,
} from './modelEdits';
import {buildStepModel, OcctResult, StepModel} from './stepModel';
import {camBlockJson, embedCamBlock, encodeCamJson, stripCamBlock} from '../cam/stepCamBlock';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const stepFile = require('../../stepFile.cjs');

const enc = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const dec = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const STEP = (eol = '\n') => ['ISO-10303-21;', 'HEADER;', 'FILE_NAME(\'x\');', 'ENDSEC;', 'DATA;', '#1=CARTESIAN_POINT(\'\',(0.,0.,0.));',
  'ENDSEC;', 'END-ISO-10303-21;', ''].join(eol);

const MOVE: ModelEdit = {faceId: 3, kind: 'move', offsetMm: 0.5, face: {type: 'planar', areaMm2: 521.46}};
const HOLE: ModelEdit = {faceId: 8, kind: 'diameter', diameterMm: 6.6, face: {type: 'cylindrical', areaMm2: 188.5, diameterMm: 6}};

describe('Model edit block in the STEP file (modelEdits.ts)', () => {
  test('[E205] [R252] [C7] the block goes right after the last ENDSEC; and nothing else changes', () => {
    for (const eol of ['\n', '\r\n']) {
      const original = enc(STEP(eol));
      const written = writeModelEdits(original, [MOVE, HOLE]);
      const text = dec(written);
      expect(text).toContain(`ENDSEC;${eol}/* TOUCHNC-EDITS v${EDITS_BLOCK_VERSION}${eol}`);
      expect(text.indexOf('/* TOUCHNC-EDITS')).toBeGreaterThan(text.lastIndexOf('#1='));
      expect(text.endsWith(`*/${eol}END-ISO-10303-21;${eol}`)).toBe(true);
      // the original bytes are the file without the block, byte for byte
      expect(dec(stripEditsBlock(written))).toBe(STEP(eol));
      // and removing every edit writes the original again
      expect(dec(writeModelEdits(written, []))).toBe(STEP(eol));
      expect(readModelEdits(written)).toEqual({status: 'ok', edits: [MOVE, HOLE]});
      // replacing the list keeps one block
      const again = writeModelEdits(written, [HOLE]);
      expect(dec(again).split('TOUCHNC-EDITS').length).toBe(2);
      expect(readModelEdits(again)).toEqual({status: 'ok', edits: [HOLE]});
    }
  });

  test('[R252] [C7] long lists are split into lines of at most 100 characters without "*"', () => {
    const edits: ModelEdit[] = Array.from({length: 30}, (_, i) => ({...MOVE, faceId: i + 1, offsetMm: 0.125 * (i + 1)}));
    const text = dec(writeModelEdits(enc(STEP()), edits));
    const block = text.slice(text.indexOf('/* TOUCHNC-EDITS'), text.indexOf('*/'));
    for (const line of block.split('\n')) expect(line.length).toBeLessThanOrEqual(100);
    expect(block.slice(2)).not.toContain('*');
    expect(readModelEdits(enc(text))).toEqual({status: 'ok', edits});
  });

  test('[R253] [R137] a legacy CAM block stays right before END-ISO-10303-21; and both strip independently', () => {
    const withCam = embedCamBlock(enc(STEP()), encodeCamJson({format: 'touchnc-cam', v: 1}));
    const both = writeModelEdits(withCam, [MOVE]);
    expect(camBlockJson(both)?.json).toContain('touchnc-cam');
    expect(readModelEdits(both)).toEqual({status: 'ok', edits: [MOVE]});
    expect(dec(stripCamBlock(stripEditsBlock(both)))).toBe(STEP());
    expect(dec(stripEditsBlock(stripCamBlock(both)))).toBe(STEP());
  });

  test('[R253] files without a block, and malformed blocks', () => {
    expect(readModelEdits(enc(STEP()))).toEqual({status: 'none'});
    const bad = (json: string, v = 1) => enc(STEP().replace('ENDSEC;\nEND-ISO', `ENDSEC;\n/* TOUCHNC-EDITS v${v}\n${json}\n*/\nEND-ISO`));
    expect(readModelEdits(bad('[{"faceId":3,'))).toEqual({status: 'invalid', reason: 'bad JSON'});
    expect(readModelEdits(bad('[]', 9))).toEqual({status: 'invalid', reason: 'unsupported version 9'});
    expect(readModelEdits(bad('{"a":1}'))).toEqual({status: 'invalid', reason: 'not a list'});
    expect(readModelEdits(bad('[{"faceId":3,"kind":"move","offsetMm":500,"face":{"type":"planar","areaMm2":1}}]')).status).toBe('invalid');
    expect(readModelEdits(bad('[{"faceId":3,"kind":"diameter","diameterMm":5,"face":{"type":"planar","areaMm2":1}}]')).status).toBe('invalid');
    const twice = JSON.stringify([MOVE, MOVE]);
    expect(readModelEdits(bad(twice))).toEqual({status: 'invalid', reason: 'face #3 edited twice'});
    expect(() => writeModelEdits(enc('not a step'), [MOVE])).toThrow('END-ISO-10303-21');
  });

  test('[R252] [C3] stepFile.cjs strips the block exactly like the renderer, on a real STEP file', () => {
    const bytes = new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', 'plate-hole-boss.step')));
    const written = writeModelEdits(bytes, [MOVE, HOLE]);
    expect(Buffer.from(stepFile.stripEditsBlock(Buffer.from(written))).equals(Buffer.from(bytes))).toBe(true);
    expect(Buffer.from(stepFile.stripEditsBlock(written)).equals(Buffer.from(stripEditsBlock(written)))).toBe(true);
    expect(conflictedStepPath('/CAM/Body.STEP')).toBe('/CAM/Body (conflicted copy).STEP');
    expect(stepFile.conflictedStepPath('/CAM/Body.STEP')).toBe('/CAM/Body (conflicted copy).STEP');
  });

  test('[R254] edit texts and the badge', () => {
    const fmt = (mm: number) => mm.toFixed(2);
    expect(describeEdit(MOVE, fmt, 'mm')).toBe('Move +0.50 mm');
    expect(describeEdit({...MOVE, offsetMm: -0.25}, fmt, 'mm')).toBe('Move \u22120.25 mm');
    expect(describeEdit(HOLE, fmt, 'mm')).toBe('\u00d86.60 mm (was \u00d86.00)');
    expect(editCountLabel(1)).toBe('1 edit');
    expect(editCountLabel(2)).toBe('2 edits');
  });
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const occtImportJs: () => Promise<{ ReadStepFile(bytes: Uint8Array, params: { linearUnit: string } | null): OcctResult }> = require('occt-import-js');

describe('What can be edited (modelEdits.ts)', () => {
  let plate: StepModel;
  let rounded: StepModel;
  let split: StepModel;
  beforeAll(async () => {
    const occt = await occtImportJs();
    const load = (f: string) => buildStepModel(occt.ReadStepFile(new Uint8Array(fs.readFileSync(path.join(__dirname, 'testdata', f))),
        {linearUnit: 'millimeter'}), f, 'local');
    plate = load('plate-hole-boss.step');
    rounded = load('rounded-cube.step');
    split = load('split-cylinders.step');
  });

  test('[R250] [R257] planar faces move, full holes and bosses take a diameter; arcs and fillets cannot', () => {
    expect(editTarget(plate, 3)).toMatchObject({kind: 'move', normal: [expect.any(Number), expect.any(Number), expect.closeTo(1, 5)]});
    expect(editTarget(plate, 8)).toMatchObject({kind: 'diameter', hole: true, diameterMm: expect.closeTo(6, 2)});
    expect(editTarget(plate, 7)).toMatchObject({kind: 'diameter', hole: false, diameterMm: expect.closeTo(8, 2)});
    expect(editTarget(rounded, 3)).toEqual({error: expect.stringContaining('not a full hole or boss')});
    expect(editTarget(plate, 99)).toEqual({error: 'Face #99 does not exist.'});
  });

  test('[R250] one edit per face: a new value replaces it, the original value removes it, values are range-checked', () => {
    let r = withEdit(plate, [], {faceId: 3, offsetMm: 0.5});
    expect(r).toEqual({edits: [{faceId: 3, kind: 'move', offsetMm: 0.5, face: {type: 'planar', areaMm2: expect.any(Number)}}]});
    r = withEdit(plate, (r as any).edits, {faceId: 8, diameterMm: 6.6});
    r = withEdit(plate, (r as any).edits, {faceId: 3, offsetMm: 0.25});
    expect((r as any).edits.map((e: ModelEdit) => [e.faceId, e.kind == 'move' ? e.offsetMm : e.diameterMm])).toEqual([[3, 0.25], [8, 6.6]]);
    expect((r as any).edits[1].face).toEqual({type: 'cylindrical', areaMm2: expect.any(Number), diameterMm: 6});
    expect((withEdit(plate, (r as any).edits, {faceId: 3, offsetMm: 0}) as any).edits.map((e: ModelEdit) => e.faceId)).toEqual([8]);
    expect((withEdit(plate, (r as any).edits, {faceId: 8, diameterMm: 6.00001}) as any).edits.map((e: ModelEdit) => e.faceId)).toEqual([3]);
    expect(withEdit(plate, [], {faceId: 3, offsetMm: 100.5})).toEqual({error: 'The offset must be between -100 and 100 mm.'});
    expect(withEdit(plate, [], {faceId: 8, diameterMm: 0})).toEqual({error: 'The diameter must be above 0 and at most 10000 mm.'});
    expect(withEdit(plate, [], {faceId: 8, offsetMm: 1})).toEqual({error: 'Face #8 is cylindrical: set its diameter instead.'});
    expect(withEdit(plate, [], {faceId: 3, diameterMm: 5})).toEqual({error: 'Face #3 is planar: move it instead.'});
    expect((withEdit(plate, [], {faceId: 3, offsetMm: 0.123456}) as any).edits[0].offsetMm).toBe(0.1235);
  });

  test('[E207] [R253] an edit whose face is not the one it was made on is not handed to the engine', () => {
    const good = (withEdit(plate, [], {faceId: 8, diameterMm: 6.6}) as any).edits[0];
    const r = engineEdits(plate, [{...good}, {faceId: 3, kind: 'move', offsetMm: 0.5, face: {type: 'planar', areaMm2: 999}}]);
    expect(r.engine).toEqual([{kind: 'diameter', faceId: 8, diameterMm: 6.6, hole: true}]);
    expect(r.failed).toEqual([{faceId: 3, reason: 'face #3 is not the face the edit was made on'}]);
    expect(engineEdits(rounded, [good]).failed).toHaveLength(1);
  });

  test('[E209] [R250] [R257] split cylinders (2-half and 3-piece) group into one canonical editable target; partial arcs do not', () => {
    // 2-half boss (#7, #8), 2-half through-hole (#9, #10), 3-piece curved-wall blind hole (#11, #12, #13)
    expect(editTarget(split, 7)).toMatchObject({kind: 'diameter', faceIds: [7, 8], hole: false, diameterMm: expect.closeTo(8, 2)});
    expect(editTarget(split, 8)).toMatchObject({kind: 'diameter', faceIds: [7, 8], hole: false, diameterMm: expect.closeTo(8, 2)});
    expect(editTarget(split, 9)).toMatchObject({kind: 'diameter', faceIds: [9, 10], hole: true, diameterMm: expect.closeTo(6, 2)});
    expect(editTarget(split, 10)).toMatchObject({kind: 'diameter', faceIds: [9, 10], hole: true, diameterMm: expect.closeTo(6, 2)});
    expect(editTarget(split, 13)).toMatchObject({kind: 'diameter', faceIds: [11, 12, 13], hole: true, diameterMm: expect.closeTo(4, 2)});
    // Curved R35 outer wall (#3) is a partial arc (51°): not editable
    expect(editTarget(split, 3)).toEqual({error: expect.stringContaining('not a full hole or boss')});

    // Multi-face selection helper
    expect(editTargetForSelection(split, [10])?.faceIds).toEqual([9, 10]);
    expect(editTargetForSelection(split, [9, 10])?.faceIds).toEqual([9, 10]);
    expect(editTargetForSelection(split, [11, 12, 13])?.faceIds).toEqual([11, 12, 13]);
    expect(editTargetForSelection(split, [9, 7])).toBeUndefined();
    expect(editTargetForSelection(split, [1, 2])).toBeUndefined();
    expect(formatEditFaces([9, 10])).toBe('Faces #9, #10');
    expect(formatEditFaces([8])).toBe('Face #8');

    // Canonicalization: editing either half updates canonical faceId #9 with no duplicates; clearing via sibling works
    const e1 = withEdit(split, [], {faceId: 10, diameterMm: 7});
    expect(e1).toMatchObject({edits: [{faceId: 9, kind: 'diameter', diameterMm: 7}]});
    const e2 = withEdit(split, (e1 as any).edits, {faceId: 9, diameterMm: 5.5});
    expect((e2 as any).edits).toHaveLength(1);
    expect((e2 as any).edits[0]).toMatchObject({faceId: 9, diameterMm: 5.5});
    expect(withoutEdit(split, (e2 as any).edits, 10)).toEqual([]);

    // engineEdits passes faceIds and refuses duplicate sibling edits
    const eng = engineEdits(split, (e2 as any).edits);
    expect(eng.engine).toEqual([{kind: 'diameter', faceId: 9, faceIds: [9, 10], diameterMm: 5.5, hole: true}]);
    const dup = engineEdits(split, [
      (e2 as any).edits[0],
      {faceId: 10, kind: 'diameter', diameterMm: 7, face: {type: 'cylindrical', areaMm2: split.faces[9].area, diameterMm: 6}},
    ]);
    expect(dup.engine).toHaveLength(1);
    expect(dup.failed).toEqual([{faceId: 10, reason: 'face #10 is part of the same cylinder as face #9'}]);
  });
});
