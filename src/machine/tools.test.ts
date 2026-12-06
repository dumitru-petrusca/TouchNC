jest.mock('../http/http', () => ({
  GET_TOOL_TABLE_CMD: '$T',
  GET_PARSER_STATE_CMD: '$G',
  sendCommandAndGetStatus: jest.fn(() => Promise.resolve()),
}));
jest.mock('../messages/messages', () => ({messages: {info: jest.fn()}}));

import {sendCommandAndGetStatus} from '../http/http';
import {cleanName, clearTool, isMeasured, loadTool, processTools, replaceTools, setCurrentToolOffset, tools} from './tools';
import {currentModal} from './modal';
import {buildModel} from '../toolpath/gcodeModel';
import {Coordinate} from '../events/eventbus';

const sent = () => (sendCommandAndGetStatus as jest.Mock).mock.calls.map(c => c[0]);

describe('tool table', () => {
  beforeEach(() => {
    (sendCommandAndGetStatus as jest.Mock).mockClear();
    localStorage.clear();
  });

  test('a tool is measured once its length is measured; an old non-zero offset also counts', () => {
    processTools('[TOOLS:1,1/4 end mill,0;2,ball,0;3,vbit,-4.2]');
    replaceTools([]);  // forget earlier measurements
    processTools('[TOOLS:1,1/4 end mill,0;2,ball,0;3,vbit,-4.2]');
    expect(isMeasured(1)).toBe(false);  // the reference: only after measuring
    expect(isMeasured(2)).toBe(false);  // offset 0: unknown
    expect(isMeasured(3)).toBe(true);
    currentModal.tool = 1;
    setCurrentToolOffset(-50);  // T1 at machine Z -50: the reference
    currentModal.tool = 2;
    setCurrentToolOffset(-47.5);  // T2 2.5 mm shorter
    expect(isMeasured(1)).toBe(true);
    expect(isMeasured(2)).toBe(true);
    expect(sent()).toContain('$T2=ball,2.5');
    expect(localStorage.getItem('touchnc.tools.referenceZ')).toBe('-50');
  });

  test('replacing the table with the program tools empties the other slots and forgets measurements', () => {
    replaceTools([{number: 1, name: '1/4 end mill'}, {number: 3, name: '60, deg V'}]);
    const s = sent();
    expect(s).toContain('$T1=1/4 end mill,0');
    expect(s).toContain('$T2=--,0');
    expect(s).toContain('$T3=60  deg V,0');  // no commas: the field separator
    expect(s.length).toBe(15);
    expect(isMeasured(1)).toBe(false);
  });

  test('clearing a tool', () => {
    currentModal.tool = 4;
    setCurrentToolOffset(10);
    clearTool(4);
    expect(sent()).toContain('$T4=--,0');
    tools[4].name = '--';
    tools[4].offset = 0;
    expect(isMeasured(4)).toBe(false);
  });

  test('loading a tool selects it, then asks for the parser state (where the current tool is reported)', async () => {
    loadTool(2);
    await new Promise(r => setTimeout(r, 0));
    expect(sent()).toEqual(['T2', '$G']);
  });

  test('names', () => {
    expect(cleanName('  a,b  ')).toBe('a b');
    expect(cleanName('')).toBe('--');
    expect(cleanName('x'.repeat(40)).length).toBe(32);
  });

  test('program tools carry the description written before their (TOOL ...) line', () => {
    const m = buildModel('(1/4 end mill)\n(TOOL T1 D=6.35)\nG1 Z-1 F100\n(TOOL T2 D=3)\nG1 Z-2\n', new Coordinate(0, 0, 0));
    expect(m.tools.map(t => [t.number, t.description])).toEqual([[1, '1/4 end mill'], [2, undefined]]);
  });
});
