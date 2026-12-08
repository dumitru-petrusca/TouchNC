import {GET_PARSER_STATE_CMD, GET_TOOL_TABLE_CMD, sendCommandAndGetStatus} from '../http/http';
import {currentModal, isInchMode, mmToCurrent, mmToDisplay} from './modal';
import {modalChannel, toolTableChannel} from '../events/eventbus';
import {range} from '../common/common';
import {messages} from '../messages/messages';

/**
 * The tool table (kept by the modified FluidNC firmware as `$T<n>=<name>,<offset>`): tool names
 * and length offsets. Offsets are relative to the reference tool, T1; T1's absolute Z (machine
 * position when it was measured) is kept here, so the other tools can be measured against it.
 * Which tools have been measured is also kept here: an offset of 0 can't tell.
 */

export interface ToolEntry {
  number: number;
  name: string;
  offset: number;
}

export const TOOL_COUNT = 15;
export const EMPTY_NAME = '--';
const MEASURED_KEY = 'touchnc.tools.measured';
const REFERENCE_KEY = 'touchnc.tools.referenceZ';

export let tools = range(0, TOOL_COUNT + 1).map(n => ({
  number: n,
  name: EMPTY_NAME,
  offset: 0.0
}) as ToolEntry);

const stored = (key: string) => typeof localStorage != 'undefined' ? localStorage.getItem(key) : null;
const measured = new Set<number>(JSON.parse(stored(MEASURED_KEY) ?? '[]'));
tools[0].offset = parseFloat(stored(REFERENCE_KEY) ?? '0') || 0;  // T1's absolute Z

/** Tells toolTableChannel's listeners that the tool table, the measured tools or the current tool changed. */
function changed() {
  toolTableChannel.sendEvent();
}

function saveMeasured() {
  localStorage.setItem(MEASURED_KEY, JSON.stringify([...measured]));
}

export const isEmpty = (n: number) => !tools[n] || tools[n].name == EMPTY_NAME || tools[n].name == '';

/** A tool's length is known: measured here, or (from before this was tracked) a non-zero offset. */
export function isMeasured(n: number): boolean {
  if (measured.has(n)) {
    return true;
  }
  return n != 1 && !isEmpty(n) && tools[n].offset != 0;
}

/**
 * Tool numbers from a program that need measuring before running. A single-tool program does not
 * need tool length offsets because Z is zeroed directly with that tool.
 */
export function unmeasuredProgramTools(toolNumbers: number[]): number[] {
  const unique = [...new Set(toolNumbers)];
  return unique.length > 1 ? unique.filter(n => !isMeasured(n)) : [];
}

/** A name the firmware accepts: no field/URL separators, at most 31 chars (char _name[32] + NUL). */
export const cleanName = (name: string) => name.replace(/[,;&#]/g, ' ').trim().substring(0, 31) || EMPTY_NAME;

/** FluidNC's `$Tn=` parses the offset in the active units (G20 multiplies by 25.4). */
function formatFirmwareOffset(offsetMm: number): string {
  const value = mmToCurrent(offsetMm);
  return Number(value.toFixed(isInchMode() ? 5 : 3)).toString();
}

export function setToolName(n: number, name: string) {
  sendCommandAndGetStatus(`$T${n}=${cleanName(name)},${formatFirmwareOffset(tools[n].offset)}`);
}

/** Selects the tool, then asks for the parser state ($G): the current tool is only reported there. */
export function loadTool(n: number) {
  sendCommandAndGetStatus(`T${n}`).then(() => sendCommandAndGetStatus(GET_PARSER_STATE_CMD));
}

export function clearTool(n: number) {
  measured.delete(n);
  saveMeasured();
  sendCommandAndGetStatus(`$T${n}=${EMPTY_NAME},0`);
  changed();
}

/**
 * Replaces the whole table with these tools (number and name): the other slots are emptied and
 * every length has to be measured again.
 */
export function replaceTools(newTools: { number: number, name: string }[]) {
  measured.clear();
  saveMeasured();
  for (let n = 1; n <= TOOL_COUNT; n++) {
    const t = newTools.find(t => t.number == n);
    sendCommandAndGetStatus(`$T${n}=${t ? cleanName(t.name) : EMPTY_NAME},0`);
  }
  changed();
}

/**
 * Sets the tool length offset for the current tool based on a Z machine position.
 * The tool table stores relative Z offsets between the tool and the reference tool 1.
 * The absolute Z position of tool 1 is stored in tool 0 and the offset of tool 1 is 0.
 */
export const setCurrentToolOffset = (zMPos: number) => {
  let n = currentModal.tool;
  let offset = 0
  if (n == 1) {
    tools[0].offset = zMPos
    localStorage.setItem(REFERENCE_KEY, '' + zMPos);
  } else {
    offset = zMPos - tools[0].offset;
  }
  measured.add(n);
  saveMeasured();
  sendCommandAndGetStatus(`$T${n}=${cleanName(tools[n].name)},${formatFirmwareOffset(offset)}`);
  messages.info(n == 1 ? `T1 measured: reference set` : `T${n} measured: ${offset >= 0 ? '+' : ''}${mmToDisplay(offset)}`);
  changed();
}

export const processTools = (msg: string) => {
  msg.replace("[TOOLS:", '').replace(']', '').split(';').map(setTool)
  changed()
}

export const processTool = (msg: string) => {
  setTool(msg.replace("[TOOL:", '').replace(']', ''));
  changed()
}

function setTool(toolStr: string) {
  const parts = toolStr.split(',');
  const n = parseInt(parts[0]);
  let tool = tools[n];
  if (!tool || n == 0) {
    return;  // tool 0 is T1's absolute Z, kept by TouchNC
  }
  tool.name = parts[1]
  tool.offset = parseFloat(parts[2])
}

export function requestTools() {
  sendCommandAndGetStatus(GET_TOOL_TABLE_CMD);
}

/** Registers the tool table's event listeners. Called once, by main.ts at startup. */
export function initTools() {
  // a unit change redraws the lengths, a tool change the current tool
  modalChannel.register(e => {
    if (e.unitsChanged() || e.toolChanged()) {
      changed();
    }
  })
}
