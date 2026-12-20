import * as fs from 'fs';
import * as path from 'path';
import {
  camBlockJson, embedCamBlock, encodeCamJson, findCamBlock, sameBytes, stripCamBlock,
} from './stepCamBlock';
import {stepFingerprint} from './camStorage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const stepFile = require('../../stepFile.cjs');

const enc = (s: string) => Uint8Array.from(Buffer.from(s, 'latin1'));
const dec = (b: Uint8Array) => Buffer.from(b).toString('latin1');

/** A small STEP file with the given line ending. */
function stepText(eol: string): string {
  return [
    'ISO-10303-21;', 'HEADER;', "FILE_DESCRIPTION(('STEP AP214'),'1');", 'ENDSEC;', 'DATA;',
    "#1 = CARTESIAN_POINT('NONE', (0.0, 0.0, 0.0));", 'ENDSEC;', 'END-ISO-10303-21;', '',
  ].join(eol);
}

/** The JSON as the block holds it: lines of at most 100 characters. */
const wrap = (json: string, eol: string) => json.match(/.{1,100}/g)!.join(eol);

const ROUNDED = path.join(__dirname, '../step/testdata/rounded-cube.step');

describe('CAM block in STEP files (stepCamBlock.ts, stepFile.cjs)', () => {
  test('[C7] (legacy block layout, read by [R138]) embeds one ASCII block before END-ISO with the file\'s CR CR LF line ending; replacing and stripping change no other byte', () => {
    const original = enc(stepText('\r\r\n'));
    const doc = {format: 'touchnc-cam', version: 1, plan: {name: 'Tête *Body*/1'},
      tools: [{number: 1, name: '6mm flat 3FL', type: 'FLAT', diameterMm: 6, fluteLengthMm: 15}]};
    const json = encodeCamJson(doc);
    expect(json).toContain('T\\u00eate \\u002aBody\\u002a/1');
    expect(json).not.toMatch(/[^\x20-\x7e]/);
    expect(json).not.toContain('*');
    expect(JSON.parse(json)).toEqual(doc);

    const withPlan = embedCamBlock(original, json);
    const text = dec(withPlan);
    const endIso = text.lastIndexOf('END-ISO-10303-21;');
    expect(json.length).toBeGreaterThan(100);
    const block = `/* TOUCHNC-CAM v1\r\r\n${wrap(json, '\r\r\n')}\r\r\n*/\r\r\n`;
    expect(text.slice(endIso - block.length, endIso)).toBe(block);
    expect(text.slice(0, endIso - block.length)).toBe(dec(original).slice(0, dec(original).lastIndexOf('END-ISO')));
    expect(text.slice(endIso)).toBe('END-ISO-10303-21;\r\r\n');
    expect(sameBytes(stripCamBlock(withPlan), original)).toBe(true);
    expect(camBlockJson(withPlan)).toEqual({json, version: 1});

    // replacing the block: only the block changes
    const json2 = encodeCamJson({...doc, plan: {name: 'Other'}});
    const replaced = embedCamBlock(withPlan, json2);
    expect(dec(replaced)).toBe(dec(original).replace('END-ISO-10303-21;', `/* TOUCHNC-CAM v1\r\r\n${wrap(json2, '\r\r\n')}\r\r\n*/\r\r\nEND-ISO-10303-21;`));
    expect(sameBytes(stripCamBlock(replaced), original)).toBe(true);
    // the Electron main process strips the same way
    expect(Buffer.from(stepFile.stripCamBlock(Buffer.from(replaced))).equals(Buffer.from(original))).toBe(true);
  });

  test('[C7] LF files and files without a line break before END-ISO round-trip exactly', () => {
    for (const original of [enc(stepText('\n')), enc(stepText('\r\n')), enc('ISO-10303-21;\nDATA;\nENDSEC;END-ISO-10303-21;')]) {
      const withPlan = embedCamBlock(original, '{"a":1}');
      expect(findCamBlock(withPlan)).toBeDefined();
      expect(sameBytes(stripCamBlock(withPlan), original)).toBe(true);
      expect(Buffer.from(stepFile.stripCamBlock(Buffer.from(withPlan))).equals(Buffer.from(original))).toBe(true);
    }
    expect(dec(embedCamBlock(enc(stepText('\n')), '{}'))).toContain('ENDSEC;\n/* TOUCHNC-CAM v1\n{}\n*/\nEND-ISO-10303-21;');
    expect(() => embedCamBlock(enc('not a step file'), '{}')).toThrow(/END-ISO/);
    expect(() => embedCamBlock(enc(stepText('\n')), '{"a":"*/"}')).toThrow(/ASCII/);
  });

  test('[R145] [C7] a comment that does not end right before the final END-ISO-10303-21; is not a CAM block and is kept', () => {
    const elsewhere = enc(stepText('\n').replace('DATA;', 'DATA;\n/* TOUCHNC-CAM v1\n{}\n*/'));
    expect(findCamBlock(elsewhere)).toBeUndefined();
    expect(sameBytes(stripCamBlock(elsewhere), elsewhere)).toBe(true);
    expect(Buffer.from(stepFile.stripCamBlock(Buffer.from(elsewhere))).equals(Buffer.from(elsewhere))).toBe(true);
    // a foreign comment right before END-ISO is not ours either
    const foreign = enc(stepText('\n').replace('END-ISO', '/* exported by CAD */\nEND-ISO'));
    expect(findCamBlock(foreign)).toBeUndefined();
    expect(sameBytes(stripCamBlock(foreign), foreign)).toBe(true);
    expect(sameBytes(stripCamBlock(embedCamBlock(foreign, '{}')), foreign)).toBe(true);
  });

  test('[R137] [R120] the model fingerprint ignores the CAM block', () => {
    const original = new Uint8Array(fs.readFileSync(ROUNDED));
    const a = embedCamBlock(original, encodeCamJson({plan: 1}));
    const b = embedCamBlock(a, encodeCamJson({plan: 2}));
    expect(stepFingerprint(a)).toBe(stepFingerprint(original));
    expect(stepFingerprint(b)).toBe(stepFingerprint(original));
    const other = new Uint8Array(original);
    other[100] ^= 1;
    expect(stepFingerprint(other)).not.toBe(stepFingerprint(original));
  });
});
