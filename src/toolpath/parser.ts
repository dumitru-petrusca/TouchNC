import {LinePos, Word, ParsedLine} from './types';
import {Toolpath} from './toolpath';

// http://reprap.org/wiki/G-code#Special_fields
// The checksum "cs" for a GCode string "cmd" (including its line number) is computed
// by exor-ing the bytes of the raw line (spaces included) up to and not including the * character.
const computeChecksum = (s: string) => {
  s = s || '';
  if (s.indexOf('*') >= 0) {
    s = s.substring(0, s.indexOf('*'));
  }

  let cs = 0;
  for (let i = 0; i < s.length; ++i) {
    const c = s[i].charCodeAt(0);
    cs ^= c;
  }
  return cs;
};

// http://linuxcnc.org/docs/html/gcode/overview.html#gcode:comments
// Comments can be embedded in a line using parentheses () or for the remainder of a line
// using a semi-colon. The semi-colon is not treated as the start of a comment when enclosed
// in parentheses.
const stripComments = (line: string) => {
  const re1 = new RegExp(/\s*\([^\)]*\)/g); // Remove anything inside the parentheses
  const re2 = new RegExp(/\s*;.*/g); // Remove anything after a semi-colon to the end of the line, including preceding spaces
  const re3 = new RegExp(/\s+/g);
  return line.replace(re1, '').replace(re2, '').replace(re3, '');
};

// @param {string} line The G-code line
export function parseLine(line: string, toolpath: Toolpath) {
  const parsedLine = new ParsedLine(line)
  const rawLine = line;
  line = stripComments(line);
  const linePos = new LinePos(line);

  if (linePos.line.length > 0 && linePos.line[0] == '$') {
    return parsedLine;
  }

  // GCode
  for (linePos.pos = 0; linePos.pos < linePos.line.length;) {
    const letter = linePos.line[linePos.pos++].toUpperCase();

    if (letter == '#') {
      //TODO-dp
      // const status = assign_param(s);
      console.error("OOPS, we cannot handle #")
      continue;
    }

    //TODO-dp
    // const value = read_number(s, false);
    const value = readFloat(linePos);
    if (isNaN(value)) {
      console.error("Bad GCode number: " + linePos.line);
      continue;
    }

    // N: Line number
    if (letter == 'N' && parsedLine.lineNumber == -1) {
      parsedLine.lineNumber = value;
      continue;
    }

    // *: Checksum
    if (letter == '*' && parsedLine.checksum == -1) {
      parsedLine.checksum = value;
      continue;
    }

    parsedLine.words.push(new Word(letter, value));
  }

  if (parsedLine.checksum != -1 && computeChecksum(rawLine) != parsedLine.checksum) {
    console.error("GCode checksum failed: " + rawLine)
    parsedLine.err = true; // checksum failed
  }

  //TODO-dp
  // perform_assignments();

  interpret(parsedLine, toolpath);
}

// Motion commands (modal group 1)
// (canned cycles are motion codes too: not drawn, but their axis words must not become a G0/G1 move)
const MOTION_CODES = new Set([0, 1, 2, 3, 38.2, 38.3, 38.4, 38.5, 73, 76, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89]);
// Non-motion G-codes that use the axis words of their line themselves (dwell, offsets, homing, machine coords,
// G43.1 dynamic tool length offset: its Z word is the offset, not a move)
const AXIS_WORD_CONSUMERS = new Set([4, 10, 28, 30, 43.1, 53, 92]);
const AXIS_LETTERS = ['X', 'Y', 'Z', 'A', 'B', 'C'];

/**
 * Executes one line as RS274/NGC does: the non-motion G/M codes first, in order, then the motion
 * (explicit, or the modal motion mode) with all the parameter words of the line. This way
 * "G0 G90 X1 Y2" moves to X1 Y2 even though the axis words follow G90.
 */
function interpret(parsedLine: ParsedLine, toolpath: Toolpath) {
  const params: any = {};
  const commands: Word[] = [];
  for (const w of parsedLine.words) {
    if (w.letter == 'G' || w.letter == 'M' || w.letter == 'T') {
      commands.push(w);
    } else {
      params[w.letter] = w.value;
    }
  }

  const handlers = toolpath.handlers as any;
  const run = (cmd: string, args: any) => {
    if (typeof handlers[cmd] == 'function') {
      handlers[cmd](args);
    } else {
      console.log("no handler for: " + cmd + " in " + parsedLine.line)
    }
  };

  let motion: string | undefined = undefined;
  let axisWordsUsed = false;
  for (const w of commands) {
    if (w.letter == 'G') {
      if (MOTION_CODES.has(w.value)) {
        motion = 'G' + w.value;
        toolpath.motionMode = w.value == 80 ? '' : motion;
        continue;
      }
      if (AXIS_WORD_CONSUMERS.has(w.value) || AXIS_WORD_CONSUMERS.has(Math.floor(w.value))) {
        axisWordsUsed = true;
      }
      run('G' + w.value, params);
    } else if (w.letter == 'M') {
      run('M' + w.value, params);
    } else {
      run('T', w.value);
    }
  }

  const hasAxisWords = AXIS_LETTERS.some(k => params[k] !== undefined);
  if (hasAxisWords && !axisWordsUsed) {
    const cmd = motion ?? toolpath.motionMode;
    if (cmd && cmd != 'G80') {
      run(cmd, params);
    }
  }
}

function readFloat(s: LinePos) {
  const re = /[+-]?[\d\.]*/
  const tail = s.line.substr(s.pos)
  const num = tail.match(re)![0]
  s.pos += num.length
  return Number(num)
}
