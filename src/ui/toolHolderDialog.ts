import {panel, trackInputFocus} from './ui';
import {button} from './button';
import {Icon, svgIcon} from './icons';
import {beep} from './feedback';
import {btnDangerClass, css, cssClass, globalCss} from './commonStyles';
import {
  numFieldButton, numFieldInlineValueClass, segmentedControl, selectField, selectInlineClass, selectRow,
} from './controls';
import {settingsInputClass, settingsInputRowClass, settingsLabelClass} from '../config/settingsStyles';
import {NumpadType} from './numpad';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {toolEditingLocked} from './toolAccess';
import {preferences} from '../config/preferences';
import {currentToMm, isInchMode, mmToCurrent, mmToDisplay} from '../machine/modal';
import {connectionChannel, modalChannel, statusReportChannel, toolTableChannel} from '../events/eventbus';
import {
  deleteToolHolder, getToolHolder, getToolHolders, importToolHolders, saveToolHolder,
} from '../machine/tools';
import {messages} from '../messages/messages';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {dropbox} from '../fs/dropboxdialog';
import {DropboxError} from '../fs/dropbox';
import {exportHoldersToDropbox, fetchHoldersFromDropbox} from '../fs/holderDropbox';
import {
  bodyToFaceDistances, faceDistancesToBody, HOLDER_FINISHES, HolderFinish, holderMaxDiameter, HolderSegment,
  holderTotalHeight, HOLDER_FLANGES, HolderFlange, parseFlange, sanitizeHolderSegment, slugifyHolderId, splitFlange,
  ToolHolder, withFlange,
} from '../machine/toolHolders';
import {extractHolderFromPhoto, preparePhotoForGemini} from '../machine/holderFromPhoto';
import {PhoneCaptureStart, PhonePhoto, PhonePhotoVerdict, phoneCaptureBridge, phonePhotoToFile} from './phoneCapture';
import {getActiveModal} from '../dialog/modaldlg';
import {encodeQr, qrToSvg} from './qrCode';
import {buildPreviewToolModel, HolderPreviewTool, ToolHolderViewer3D} from './toolHolderViewer3d';
import {shankDiameterOf} from '../toolpath/gcodeModel';

export type {HolderPreviewTool};

/**
 * Tool holder manager dialog (`#tool-holders-dialog`, [U89], [R258], [R259]):
 * - Browse one flat, editable holder library ([R286]): every holder can be renamed, edited,
 *   duplicated and deleted.
 * - Interactive 3D revolved preview (falling back to clickable 2D SVG when WebGL is unavailable)
 *   showing tool + stickout + revolved holder segments shaded by finish, with tap-to-select segments.
 * - Spindle flange selector (`None`, `CAT40`, `BT40`, `CAT30`, `BT30`, [R287]) and focused
 *   single-segment inspector in active units (mm/in), listing body segments from the flange face
 *   down with each segment's bottom distance from that face ([R290], [R291]).
 */

/**
 * One body segment in the flange-down editor ([R290]): index 0 sits directly under the flange (or
 * at the holder top), the last one is the nose. Values are exact mm, formatted in active units on
 * render, so unedited values never drift through unit rounding.
 */
interface DraftSegment {
  /** Distance from the flange face to the segment's bottom end (mm), strictly increasing. */
  bottomAtMm: number;
  bottomDiaMm: number;
  /** Diameter at the end nearer the flange (mm). */
  topDiaMm: number;
  finish: HolderFinish;
}

interface HolderDraft {
  id: string;
  name: string;
  style?: ToolHolder['style'];
  isNew: boolean;
  flange?: HolderFlange;
  /** Body segments, flange-down ([R290]). */
  body: DraftSegment[];
}

/** Length of a new segment appended below the nose by `+ Add` ([R291]). */
const ADD_SEGMENT_LENGTH_MM = 10;

const FINISH_LABELS: Record<HolderFinish, string> = {
  nut: 'Black nut',
  'steel-nut': 'Steel nut',
  steel: 'Steel',
  dark: 'Dark',
  knurled: 'Knurled',
};

function formatInputNum(mm: number): string {
  const val = mmToCurrent(mm);
  return Number(val.toFixed(isInchMode() ? 4 : 3)).toString();
}

function formatCompactDim(mm: number): string {
  const text = mmToDisplay(mm).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return isInchMode() ? `${text}"` : `${text} mm`;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const roundMm = (mm: number) => Math.round(mm * 10000) / 10000;

/** Stored bottom-up body segments → flange-down editor rows ([R290]). */
function toDraftRows(body: readonly HolderSegment[]): DraftSegment[] {
  return bodyToFaceDistances(body).map(r => ({
    bottomAtMm: r.bottomFromFaceMm,
    bottomDiaMm: r.bottomDiameterMm,
    topDiaMm: r.topDiameterMm,
    finish: r.finish ?? 'steel',
  }));
}

/**
 * [M69] when `bottomAtMm` for row `idx` is not between the row above's bottom (first row: `0`)
 * and the row below's ([R290]); undefined when it fits.
 */
function bottomAtError(rows: readonly DraftSegment[], idx: number, bottomAtMm: number): string | undefined {
  const min = idx > 0 ? rows[idx - 1].bottomAtMm : 0;
  const max = idx + 1 < rows.length ? rows[idx + 1].bottomAtMm : undefined;
  if (roundMm(bottomAtMm - min) > 0 && (max == undefined || roundMm(max - bottomAtMm) > 0)) return undefined;
  const upper = max != undefined ? ` and less than ${formatCompactDim(max)}` : '';
  return `Segment ${idx + 1}: Bottom must be more than ${formatCompactDim(min)}${upper}.`;
}

/** Flange-down editor rows → stored bottom-up body segments ([R290]), validated. */
function parseDraftSegments(rows: DraftSegment[]): { segments: HolderSegment[]; error?: string } {
  if (rows.length == 0) {
    return {segments: [], error: 'Add at least one holder segment.'};
  }
  for (let i = 0; i < rows.length; i++) {
    const err = bottomAtError(rows.slice(0, i + 1), i, rows[i].bottomAtMm);
    if (err) return {segments: [], error: err};
  }
  const body = faceDistancesToBody(rows.map(r => ({
    bottomFromFaceMm: r.bottomAtMm,
    bottomDiameterMm: r.bottomDiaMm,
    topDiameterMm: r.topDiaMm,
    finish: r.finish,
  }))) ?? [];
  const out: HolderSegment[] = [];
  for (let j = 0; j < body.length; j++) {
    const seg = sanitizeHolderSegment(body[j]);
    if (!seg) {
      return {segments: [], error: `Segment ${body.length - j}: dimensions out of range.`};
    }
    out.push(seg);
  }
  return {segments: out};
}

/**
 * Pure helper generating the 2D SVG side-profile preview of a holder mounted on a tool ([U89]).
 * Highlights `selectedSegmentIndex` with a bright cyan stroke and `data-selected="true"`.
 * Used both as the clickable WebGL fallback and in unit tests.
 */
export function renderHolderProfileSvg(
    segments: readonly HolderSegment[],
    previewTool?: HolderPreviewTool,
    selectedSegmentIndex?: number,
): string {
  const W = 280;
  const H = 260;
  const cx = W / 2;
  const padTop = 28;
  const padBottom = 18;
  const padSides = 56;

  if (segments.length == 0) {
    return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Tool holder profile preview">`
        + `<text x="${cx}" y="${H / 2}" text-anchor="middle" fill="var(--muted, #888)" font-size="12">Enter valid segment dimensions</text></svg>`;
  }

  const tool = buildPreviewToolModel(previewTool, segments);
  const cutD = tool.diameter;
  const shankD = shankDiameterOf(tool);
  const stickout = tool.stickout!;
  const tipH = tool.shape == 'ball'
      ? cutD / 2
      : tool.shape == 'bull'
          ? Math.min(tool.cornerRadius ?? 0, cutD / 2)
          : tool.shape == 'v'
              ? (cutD / 2) / Math.tan(Math.max(1, Math.min(179, tool.angle)) * Math.PI / 360)
              : 0;
  const rawFlute = tool.fluteLength && tool.fluteLength > 0
      ? tool.fluteLength
      : Math.min(stickout * 0.65, Math.max(cutD * 2.5, tipH));
  const clampedFlute = Math.max(tipH, Math.min(stickout, rawFlute));

  const holderH = holderTotalHeight(segments);
  const maxD = Math.max(holderMaxDiameter(segments), cutD, shankD, 10);
  const totalH = holderH + stickout;

  const availW = W - padSides * 2;
  const availH = H - padTop - padBottom;
  const scale = Math.min(availW / maxD, availH / Math.max(totalH, 1));

  const drawTotalH = totalH * scale;
  const yTop = padTop + (availH - drawTotalH) / 2;
  const yNose = yTop + holderH * scale;
  const yTip = yNose + stickout * scale;
  const yFluteTop = yTip - clampedFlute * scale;

  const finishFill = (f: HolderFinish | undefined): string => {
    switch (f) {
      case 'nut': return 'url(#th-grad-nut)';
      case 'dark': return 'url(#th-grad-dark)';
      case 'knurled': return 'url(#th-grad-knurl)';
      default: return 'url(#th-grad-steel)';
    }
  };
  const finishStroke = (f: HolderFinish | undefined): string => {
    switch (f) {
      case 'nut': return '#161b22';
      case 'dark': return '#232a32';
      case 'knurled': return '#2f3740';
      default: return '#5b6775';
    }
  };

  const parts: string[] = [];

  // Tool shank (from holder nose down to top of flutes)
  const shankHalfW = Math.max(1.5, (shankD / 2) * scale);
  const cutHalfW = Math.max(1.5, (cutD / 2) * scale);
  if (yFluteTop > yNose + 0.5) {
    parts.push(
        `<rect x="${(cx - shankHalfW).toFixed(2)}" y="${yNose.toFixed(2)}" `
        + `width="${(shankHalfW * 2).toFixed(2)}" height="${(yFluteTop - yNose).toFixed(2)}" `
        + `fill="url(#th-grad-shank)" stroke="#5b6775" stroke-width="0.9"/>`,
    );
  }
  // Tool flutes (from top of flutes down to tool tip, matching cutter shape)
  if (yTip > yFluteTop + 0.5) {
    const flH = yTip - yFluteTop;
    const taper = tool.taper ? Math.tan(tool.taper * Math.PI / 180) : 0;
    const topHalfW = Math.max(1.5, ((cutD / 2) + Math.max(0, clampedFlute - tipH) * taper) * scale);
    if (tool.shape == 'v') {
      const yShoulder = Math.max(yFluteTop, yTip - tipH * scale);
      const poly = [
        `${(cx - topHalfW).toFixed(2)},${yFluteTop.toFixed(2)}`,
        `${(cx + topHalfW).toFixed(2)},${yFluteTop.toFixed(2)}`,
        `${(cx + cutHalfW).toFixed(2)},${yShoulder.toFixed(2)}`,
        `${cx.toFixed(2)},${yTip.toFixed(2)}`,
        `${(cx - cutHalfW).toFixed(2)},${yShoulder.toFixed(2)}`,
      ].join(' ');
      parts.push(`<polygon points="${poly}" fill="url(#th-grad-flute)" stroke="#3d5a80" stroke-width="0.9"/>`);
    } else if (tool.shape == 'ball') {
      const rPx = Math.min(cutHalfW, flH);
      const yArc = yTip - rPx;
      const d = `M ${(cx - topHalfW).toFixed(2)},${yFluteTop.toFixed(2)} `
          + `L ${(cx + topHalfW).toFixed(2)},${yFluteTop.toFixed(2)} `
          + `L ${(cx + cutHalfW).toFixed(2)},${yArc.toFixed(2)} `
          + `A ${rPx.toFixed(2)},${rPx.toFixed(2)} 0 0 1 ${(cx - cutHalfW).toFixed(2)},${yArc.toFixed(2)} Z`;
      parts.push(`<path d="${d}" fill="url(#th-grad-flute)" stroke="#3d5a80" stroke-width="0.9"/>`);
    } else if (tool.shape == 'bull' && tipH > 0) {
      const rPx = Math.min(cutHalfW, flH, tipH * scale);
      const yArc = yTip - rPx;
      const d = `M ${(cx - topHalfW).toFixed(2)},${yFluteTop.toFixed(2)} `
          + `L ${(cx + topHalfW).toFixed(2)},${yFluteTop.toFixed(2)} `
          + `L ${(cx + cutHalfW).toFixed(2)},${yArc.toFixed(2)} `
          + `A ${rPx.toFixed(2)},${rPx.toFixed(2)} 0 0 1 ${(cx + cutHalfW - rPx).toFixed(2)},${yTip.toFixed(2)} `
          + `L ${(cx - cutHalfW + rPx).toFixed(2)},${yTip.toFixed(2)} `
          + `A ${rPx.toFixed(2)},${rPx.toFixed(2)} 0 0 1 ${(cx - cutHalfW).toFixed(2)},${yArc.toFixed(2)} Z`;
      parts.push(`<path d="${d}" fill="url(#th-grad-flute)" stroke="#3d5a80" stroke-width="0.9"/>`);
    } else if (taper > 0) {
      const poly = [
        `${(cx - topHalfW).toFixed(2)},${yFluteTop.toFixed(2)}`,
        `${(cx + topHalfW).toFixed(2)},${yFluteTop.toFixed(2)}`,
        `${(cx + cutHalfW).toFixed(2)},${yTip.toFixed(2)}`,
        `${(cx - cutHalfW).toFixed(2)},${yTip.toFixed(2)}`,
      ].join(' ');
      parts.push(`<polygon points="${poly}" fill="url(#th-grad-flute)" stroke="#3d5a80" stroke-width="0.9"/>`);
    } else {
      parts.push(
          `<rect x="${(cx - cutHalfW).toFixed(2)}" y="${yFluteTop.toFixed(2)}" `
          + `width="${(cutHalfW * 2).toFixed(2)}" height="${flH.toFixed(2)}" `
          + `fill="url(#th-grad-flute)" stroke="#3d5a80" stroke-width="0.9"/>`,
      );
    }
    const step = Math.max(5, Math.min(10, cutHalfW * 1.4));
    const yFluteEnd = tool.shape == 'v' ? Math.max(yFluteTop, yTip - tipH * scale) : yTip - 1.5;
    for (let fy = yFluteTop + step * 0.6; fy < yFluteEnd; fy += step) {
      const fy2 = Math.min(yFluteEnd, fy + step * 0.55);
      parts.push(
          `<line x1="${(cx - cutHalfW + 0.8).toFixed(2)}" y1="${fy.toFixed(2)}" `
          + `x2="${(cx + cutHalfW - 0.8).toFixed(2)}" y2="${fy2.toFixed(2)}" `
          + `stroke="#3d5a80" stroke-width="0.7" stroke-opacity="0.55"/>`,
      );
    }
  }

  // Holder segments (ordered bottom-up from yNose upward to yTop)
  let zAccum = 0;
  let selectedOverlay = '';
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const yBot = yNose - zAccum * scale;
    const ySegTop = yNose - (zAccum + s.heightMm) * scale;
    const rBot = (s.bottomDiameterMm / 2) * scale;
    const rTop = (s.topDiameterMm / 2) * scale;
    const pts = [
      `${(cx - rBot).toFixed(2)},${yBot.toFixed(2)}`,
      `${(cx + rBot).toFixed(2)},${yBot.toFixed(2)}`,
      `${(cx + rTop).toFixed(2)},${ySegTop.toFixed(2)}`,
      `${(cx - rTop).toFixed(2)},${ySegTop.toFixed(2)}`,
    ].join(' ');
    const isSelected = selectedSegmentIndex !== undefined && i == selectedSegmentIndex;
    const stroke = isSelected ? '#38bdf8' : finishStroke(s.finish);
    const strokeWidth = isSelected ? '2' : '1';
    const selAttr = isSelected ? ' data-selected="true"' : '';
    parts.push(
        `<polygon data-segment="${i}" data-finish="${s.finish ?? 'steel'}"${selAttr} points="${pts}" `
        + `fill="${finishFill(s.finish)}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`,
    );
    if (s.finish == 'knurled') {
      parts.push(`<polygon points="${pts}" fill="url(#th-pattern-knurl)" opacity="0.45" pointer-events="none"/>`);
    } else if (s.finish == 'nut' || s.finish == 'steel-nut') {
      const segH = yBot - ySegTop;
      if (segH >= 8) {
        const slotY = ySegTop + segH * 0.35;
        const slotH = Math.max(2.5, segH * 0.25);
        const slotW = Math.max(2, Math.min(rBot, rTop) * 0.22);
        parts.push(
            `<rect x="${(cx - rBot + 2).toFixed(2)}" y="${slotY.toFixed(2)}" width="${slotW.toFixed(2)}" height="${slotH.toFixed(2)}" fill="#11161c" rx="1" pointer-events="none"/>`,
            `<rect x="${(cx + rBot - 2 - slotW).toFixed(2)}" y="${slotY.toFixed(2)}" width="${slotW.toFixed(2)}" height="${slotH.toFixed(2)}" fill="#11161c" rx="1" pointer-events="none"/>`,
        );
      }
    }
    if (isSelected) {
      selectedOverlay = `<polygon points="${pts}" fill="#38bdf8" fill-opacity="0.16" stroke="#38bdf8" stroke-width="2" pointer-events="none"/>`;
    }
    zAccum += s.heightMm;
  }
  if (selectedOverlay) {
    parts.push(selectedOverlay);
  }

  // Centerline
  parts.push(
      `<line x1="${cx}" y1="${(yTop - 6).toFixed(2)}" x2="${cx}" y2="${(yTip + 6).toFixed(2)}" `
      + `stroke="#8899aa" stroke-width="0.7" stroke-dasharray="4 3" opacity="0.65" pointer-events="none"/>`,
  );

  // Dimension annotations: max Ø (top), holder height (right), stickout (left)
  const maxHalfW = (holderMaxDiameter(segments) / 2) * scale;
  const dimTopY = Math.max(12, yTop - 8);
  const dimRightX = Math.min(W - 44, cx + maxHalfW + 12);
  const dimLeftX = Math.max(44, cx - Math.max(maxHalfW, shankHalfW) - 12);

  parts.push(
      `<line x1="${(cx - maxHalfW).toFixed(2)}" y1="${dimTopY.toFixed(2)}" x2="${(cx + maxHalfW).toFixed(2)}" y2="${dimTopY.toFixed(2)}" stroke="#5c9ce6" stroke-width="0.9" pointer-events="none"/>`,
      `<text x="${cx}" y="${(dimTopY - 3).toFixed(2)}" text-anchor="middle" fill="var(--text, #ddd)" font-size="10.5" font-weight="600" pointer-events="none">\u00d8${escapeXml(formatCompactDim(holderMaxDiameter(segments)))}</text>`,
      `<line x1="${dimRightX.toFixed(2)}" y1="${yTop.toFixed(2)}" x2="${dimRightX.toFixed(2)}" y2="${yNose.toFixed(2)}" stroke="#5c9ce6" stroke-width="0.9" pointer-events="none"/>`,
      `<line x1="${(dimRightX - 3).toFixed(2)}" y1="${yTop.toFixed(2)}" x2="${(dimRightX + 3).toFixed(2)}" y2="${yTop.toFixed(2)}" stroke="#5c9ce6" stroke-width="0.9" pointer-events="none"/>`,
      `<line x1="${(dimRightX - 3).toFixed(2)}" y1="${yNose.toFixed(2)}" x2="${(dimRightX + 3).toFixed(2)}" y2="${yNose.toFixed(2)}" stroke="#5c9ce6" stroke-width="0.9" pointer-events="none"/>`,
      `<text x="${(dimRightX + 5).toFixed(2)}" y="${((yTop + yNose) / 2 + 3.5).toFixed(2)}" text-anchor="start" fill="var(--text, #ddd)" font-size="10" pointer-events="none">${escapeXml(formatCompactDim(holderH))}</text>`,
      `<line x1="${dimLeftX.toFixed(2)}" y1="${yNose.toFixed(2)}" x2="${dimLeftX.toFixed(2)}" y2="${yTip.toFixed(2)}" stroke="#e59a38" stroke-width="0.9" pointer-events="none"/>`,
      `<line x1="${(dimLeftX - 3).toFixed(2)}" y1="${yNose.toFixed(2)}" x2="${(dimLeftX + 3).toFixed(2)}" y2="${yNose.toFixed(2)}" stroke="#e59a38" stroke-width="0.9" pointer-events="none"/>`,
      `<line x1="${(dimLeftX - 3).toFixed(2)}" y1="${yTip.toFixed(2)}" x2="${(dimLeftX + 3).toFixed(2)}" y2="${yTip.toFixed(2)}" stroke="#e59a38" stroke-width="0.9" pointer-events="none"/>`,
      `<text x="${(dimLeftX - 5).toFixed(2)}" y="${((yNose + yTip) / 2 + 3.5).toFixed(2)}" text-anchor="end" fill="#e59a38" font-size="10" pointer-events="none">SO ${escapeXml(formatCompactDim(stickout))}</text>`,
  );

  return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Tool holder profile preview">`
      + `<defs>`
      + `<linearGradient id="th-grad-steel" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#8b96a3"/><stop offset="35%" stop-color="#dce4ec"/><stop offset="70%" stop-color="#adb7c2"/><stop offset="100%" stop-color="#75808d"/></linearGradient>`
      + `<linearGradient id="th-grad-nut" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#1e242c"/><stop offset="38%" stop-color="#414b57"/><stop offset="75%" stop-color="#28303a"/><stop offset="100%" stop-color="#191e25"/></linearGradient>`
      + `<linearGradient id="th-grad-dark" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#313942"/><stop offset="38%" stop-color="#586370"/><stop offset="75%" stop-color="#3d4652"/><stop offset="100%" stop-color="#293038"/></linearGradient>`
      + `<linearGradient id="th-grad-knurl" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#434b54"/><stop offset="38%" stop-color="#6b7480"/><stop offset="75%" stop-color="#4e5660"/><stop offset="100%" stop-color="#383f47"/></linearGradient>`
      + `<linearGradient id="th-grad-shank" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#96a1ad"/><stop offset="40%" stop-color="#e4ebf2"/><stop offset="100%" stop-color="#7f8b98"/></linearGradient>`
      + `<linearGradient id="th-grad-flute" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#7fa4cf"/><stop offset="45%" stop-color="#c4daf2"/><stop offset="100%" stop-color="#5c82ad"/></linearGradient>`
      + `<pattern id="th-pattern-knurl" width="6" height="6" patternUnits="userSpaceOnUse"><path d="M0 0L6 6M6 0L0 6" stroke="#181d23" stroke-width="0.9"/></pattern>`
      + `</defs>`
      + parts.join('')
      + `</svg>`;
}

class ToolHolderDialog {
  private readonly shell: DialogShell;
  private readonly listPane = panel('tool-holders-list', listClass);
  private readonly detailPane = panel('tool-holder-detail', detailClass);
  private readonly headerEl = panel('', detailHeaderClass);
  private readonly errorEl = panel('tool-holder-error', errorClass);
  /** Dropbox export/import confirmations ([R294], [R295], [M70]). */
  private readonly noticeEl = panel('tool-holder-notice', noticeClass);
  private readonly previewWrap = panel('tool-holder-preview', previewWrapClass);
  private readonly previewStage = panel('', previewStageClass);
  private readonly inspectorEl = panel('tool-holder-inspector', inspectorClass);
  private readonly previewTool?: HolderPreviewTool;
  private readonly newBtn: HTMLButtonElement;
  private readonly photoBtn: HTMLButtonElement;
  private readonly dupBtn: HTMLButtonElement;
  private readonly delBtn: HTMLButtonElement;
  private readonly exportBtn: HTMLButtonElement;
  private readonly importBtn: HTMLButtonElement;
  private readonly photoInput: HTMLInputElement;
  // Phone capture ([R285]): only with the Electron bridge
  private readonly phone = phoneCaptureBridge();
  private readonly phoneBtn: HTMLButtonElement | null = null;
  private readonly phonePanel = panel('tool-holder-phone-panel', phonePanelClass);
  private readonly phoneQr = panel('tool-holder-phone-qr', phoneQrClass);
  private readonly phoneUrl = panel('tool-holder-phone-url', phoneUrlClass);
  private readonly phoneIp = panel('tool-holder-phone-ip', phoneUrlClass);
  private readonly phoneStatus = panel('tool-holder-phone-status', phoneStatusClass);
  /** Hides the QR panel; disabled once recognition of a received photo has started ([R285]). */
  private readonly phoneCancelBtn = button('tool-holder-phone-cancel', 'Cancel', 'Hide the phone link',
      () => this.closePhonePanel());
  private phoneSessionUrl = '';
  private phoneStarting = false;
  private dialogClosed = false;

  private selectedId: string;
  private selectedSegIdx = 0;
  private draft: HolderDraft | null = null;
  private errorMsg = '';
  private photoBusy = false;
  private photoAbort: AbortController | null = null;
  /** A Dropbox export or import download is running ([R294], [R295]). */
  private dropboxBusy: 'export' | 'import' | null = null;
  private noticeMsg = '';
  private viewer3d: ToolHolderViewer3D | null = null;
  private viewer3dUnavailable = false;
  private pendingCameraReset = true;
  private autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private savingOwnDraft = false;
  private saveInFlight = false;
  private saveQueued = false;

  constructor(initialHolderId?: string, previewTool?: HolderPreviewTool) {
    this.previewTool = previewTool;
    const all = getToolHolders();
    this.selectedId = (initialHolderId && all.some(h => h.id == initialHolderId))
        ? initialHolderId
        : (all.find(h => h.id == 'er16')?.id ?? all[0]?.id ?? '');
    this.loadDraftForSelection();

    // Persistent workspace containers so 3D camera orbit/zoom survives live segment edits
    this.previewWrap.append(this.previewStage);
    this.previewStage.addEventListener('click', this.onSvgClick);

    // Right column: holder name + actions above the segment inspector; the preview takes the full height.
    const side = panel('tool-holder-side', sideClass, [this.headerEl, this.inspectorEl]);
    const workspace = panel('', workspaceClass, [this.previewWrap, side]);
    this.detailPane.append(this.errorEl, this.noticeEl, workspace);

    // Icon-only actions in two rows above the holder list ([U89]); titles are the tooltips.
    const icon = (i: Icon) => svgIcon(i, '1.5em', '1.5em');
    this.newBtn = button('tool-holder-new', icon(Icon.plus), 'New holder', () => this.createNew(), '', iconBtnClass);
    this.photoBtn = button('tool-holder-from-photo', icon(Icon.camera), 'Import a holder from a side photo',
        () => this.requestPhotoImport(), '', iconBtnClass);
    this.dupBtn = button('tool-holder-duplicate', icon(Icon.copy), 'Duplicate this holder',
        () => this.duplicateSelected(), '', iconBtnClass);
    this.delBtn = button('tool-holder-delete', icon(Icon.trash), 'Delete this holder',
        () => { void this.deleteDraft(); }, '', iconBtnClass);
    this.delBtn.classList.add(btnDangerClass.name);
    this.exportBtn = button('tool-holders-export', icon(Icon.upload), EXPORT_TITLE,
        () => void this.exportToDropbox(), '', iconBtnClass);
    this.importBtn = button('tool-holders-import', icon(Icon.download), IMPORT_TITLE,
        () => void this.importFromDropbox(), '', iconBtnClass);
    this.photoInput = document.createElement('input');
    this.photoInput.id = 'tool-holder-photo-input';
    this.photoInput.type = 'file';
    this.photoInput.accept = 'image/jpeg,image/png,image/webp,image/heic,image/heif,.jpg,.jpeg,.png,.webp,.heic,.heif';
    this.photoInput.style.display = 'none';
    this.photoInput.onchange = () => {
      const file = this.photoInput.files?.[0];
      this.photoInput.value = '';
      if (file) {
        void this.importFromPhoto(file);
      }
    };
    if (this.phone) {
      this.phoneBtn = button('tool-holder-from-phone', icon(Icon.phone), 'Take the holder photo with your phone',
          () => void this.togglePhonePanel(), '', iconBtnClass);
      this.phonePanel.append(
          this.phoneQr,
          this.phoneUrl,
          this.phoneIp,
          panel('', phoneHintClass, PHONE_HINT),
          this.phoneStatus,
          panel('', phoneLinksClass, [this.phoneCancelBtn]),
      );
      this.phonePanel.style.display = 'none';
    }
    const addRow = [this.photoBtn, ...(this.phoneBtn ? [this.phoneBtn] : []), this.newBtn];
    const actions = panel('tool-holders-actions', listActionsClass, [
      panel('', listActionsRowClass, addRow),
      panel('', listActionsRowClass, [this.dupBtn, this.delBtn, this.exportBtn, this.importBtn]),
      this.photoInput,
    ]);
    const listWrap = panel('tool-holders-list-pane', listPaneClass, [actions, this.listPane]);
    const body = panel('tool-holders-body', bodyClass, [listWrap, this.detailPane]);
    if (this.phone) body.append(this.phonePanel);

    const onUpdate = () => {
      if (this.savingOwnDraft) return;
      this.render();
    };
    const onModal = (e: { unitsChanged(): boolean }) => {
      // Draft values are exact mm; a unit switch only reformats them.
      if (e.unitsChanged()) this.render();
    };
    const onStatus = (e: { nameChanged(): boolean }) => {
      if (e.nameChanged()) this.render();
    };
    connectionChannel.register(onUpdate, 'tool-holder-dialog');
    toolTableChannel.register(onUpdate, 'tool-holder-dialog');
    modalChannel.register(onModal, 'tool-holder-dialog');
    statusReportChannel.register(onStatus, 'tool-holder-dialog');

    this.shell = new DialogShell({
      id: 'tool-holders-dialog',
      title: 'Tool holders',
      size: 'large',
      contentCss: dialogBoxClass,
      body,
      actions: [dialogButton('tool-holders-close', 'Close', () => this.shell.close())],
      onClosed: () => {
        this.dialogClosed = true;
        if (activeDialog === this) activeDialog = null;
        this.flushAutoSave();
        this.photoAbort?.abort();
        this.photoAbort = null;
        this.photoBusy = false;
        connectionChannel.unregister(onUpdate);
        toolTableChannel.unregister(onUpdate);
        modalChannel.unregister(onModal);
        statusReportChannel.unregister(onStatus);
        this.previewStage.removeEventListener('click', this.onSvgClick);
        this.viewer3d?.dispose();
        this.viewer3d = null;
      },
    });
    activeDialog = this;
    this.initViewer3D();
    this.render();
  }

  /** A photo import is running ([R285] rejects phone photos meanwhile). */
  isPhotoBusy(): boolean {
    return this.photoBusy;
  }

  showError(message: string) {
    this.errorMsg = message;
    this.updateErrorBanner();
  }

  private initViewer3D() {
    if (this.viewer3d || this.viewer3dUnavailable) return;
    try {
      this.viewer3d = new ToolHolderViewer3D(this.previewStage, {
        onSelectSegment: (idx) => this.selectSegment(this.flipSegmentIndex(idx)),
      });
    } catch {
      this.viewer3d = null;
      this.viewer3dUnavailable = true;
    }
  }

  private readonly onSvgClick = (e: MouseEvent) => {
    if (this.viewer3d) return;
    const poly = (e.target as Element | null)?.closest('polygon[data-segment]');
    if (!poly) return;
    const idx = Number(poly.getAttribute('data-segment'));
    if (!Number.isInteger(idx)) return;
    const {bodyCount} = this.currentBodyInfo();
    if (idx >= 0 && idx < bodyCount) {
      this.selectSegment(this.flipSegmentIndex(idx));
    }
  };

  /**
   * Maps between editor row indices (flange-down, [R290]) and stored body segment indices
   * (bottom-up from the nose, used by the previews); the mapping is its own inverse.
   */
  private flipSegmentIndex(idx: number): number {
    return (this.draft?.body.length ?? 0) - 1 - idx;
  }

  private loadDraftForSelection() {
    this.errorMsg = '';
    const h = getToolHolder(this.selectedId);
    if (h) {
      const {body, flange} = splitFlange(h.segments);
      this.draft = {
        id: h.id,
        name: h.name,
        style: h.style ?? 'custom',
        isNew: false,
        flange,
        body: toDraftRows(body),
      };
      this.selectedSegIdx = 0;
    } else {
      this.draft = null;
      this.selectedSegIdx = 0;
    }
  }

  private currentBodyInfo(): { bodyCount: number; flange?: HolderFlange; fullSegments: HolderSegment[] } {
    if (this.draft) {
      const parsed = parseDraftSegments(this.draft.body);
      const fullSegments = parsed.segments.length > 0
          ? withFlange(parsed.segments, this.draft.flange)
          : [];
      return {bodyCount: this.draft.body.length, flange: this.draft.flange, fullSegments};
    }
    return {bodyCount: 0, fullSegments: []};
  }

  private selectHolder(id: string) {
    if (id != this.selectedId) {
      this.flushAutoSave();
    }
    this.selectedId = id;
    this.pendingCameraReset = true;
    this.loadDraftForSelection();
    this.render();
  }

  private selectSegment(idx: number) {
    const {bodyCount} = this.currentBodyInfo();
    if (idx < 0 || idx >= bodyCount) return;
    if (this.selectedSegIdx == idx) return;
    this.selectedSegIdx = idx;
    this.renderInspector(toolEditingLocked());
    if (this.viewer3d) {
      this.viewer3d.setSelection(this.flipSegmentIndex(this.selectedSegIdx));
    } else {
      this.updateLivePreviewAndError();
    }
  }

  private createNew() {
    if (toolEditingLocked()) return;
    this.flushAutoSave();
    const existingIds = getToolHolders().map(h => h.id);
    const names = new Set(getToolHolders().map(h => h.name));
    let name = 'Custom holder';
    for (let i = 2; names.has(name); i++) name = `Custom holder ${i}`;
    const id = slugifyHolderId(name, existingIds);
    this.selectedId = id;
    this.selectedSegIdx = 0;
    this.pendingCameraReset = true;
    this.errorMsg = '';
    this.draft = {
      id,
      name,
      style: 'custom',
      isNew: true,
      flange: 'CAT40',
      body: toDraftRows([
        {heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'},
        {heightMm: 25, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'dark'},
      ]),
    };
    this.render();
    this.flushAutoSave();
  }

  private requestPhotoImport() {
    if (toolEditingLocked() || this.photoBusy) return;
    if (!preferences.geminiApiKey()) {
      this.errorMsg = 'Add a Gemini API key in Preferences to import a holder from a photo.';
      this.updateErrorBanner();
      return;
    }
    this.errorMsg = '';
    this.updateErrorBanner();
    this.photoInput.click();
  }

  private async importFromPhoto(file: File) {
    if (toolEditingLocked() || this.photoBusy) return;
    const apiKey = preferences.geminiApiKey();
    if (!apiKey) {
      this.errorMsg = 'Add a Gemini API key in Preferences to import a holder from a photo.';
      this.updateErrorBanner();
      return;
    }
    this.photoBusy = true;
    this.errorMsg = '';
    this.photoAbort?.abort();
    const controller = new AbortController();
    this.photoAbort = controller;
    this.render();
    try {
      const {base64, mimeType} = await preparePhotoForGemini(file);
      if (controller.signal.aborted) return;
      const extracted = await extractHolderFromPhoto({
        base64,
        mimeType,
        apiKey,
        model: preferences.geminiModel(),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const existingIds = getToolHolders().map(h => h.id);
      const id = slugifyHolderId(extracted.name, existingIds);
      this.flushAutoSave();
      this.selectedId = id;
      this.selectedSegIdx = 0;
      this.pendingCameraReset = true;
      this.errorMsg = '';
      this.draft = {
        id,
        name: extracted.name,
        style: extracted.style ?? 'custom',
        isNew: true,
        flange: extracted.flange,
        body: toDraftRows(extracted.segments),
      };
      this.flushAutoSave();
    } catch (err) {
      if (controller.signal.aborted || (err instanceof Error && err.name == 'AbortError')) {
        return;
      }
      this.errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      if (this.photoAbort === controller) {
        this.photoAbort = null;
        this.photoBusy = false;
        if (!controller.signal.aborted) {
          this.render();
        }
      }
    }
  }

  /** `Phone` toggles the QR panel ([R285]). */
  private async togglePhonePanel() {
    if (this.phonePanel.style.display != 'none') {
      this.closePhonePanel();
      return;
    }
    await this.requestPhoneCapture();
  }

  /** Opens the phone QR panel, starting (or reusing) the persistent LAN receiver ([R285]). */
  private async requestPhoneCapture() {
    if (!this.phone || toolEditingLocked() || this.photoBusy || this.phoneStarting) return;
    if (!preferences.geminiApiKey()) {
      this.errorMsg = 'Add a Gemini API key in Preferences to import a holder from a photo.';
      this.updateErrorBanner();
      return;
    }
    this.errorMsg = '';
    this.updateErrorBanner();
    this.phoneStarting = true;
    this.render();
    let res: PhoneCaptureStart;
    try {
      res = await this.phone.start();
    } catch (err) {
      res = {ok: false, error: `Cannot start the phone receiver: ${err instanceof Error ? err.message : String(err)}`};
    } finally {
      this.phoneStarting = false;
    }
    if (this.dialogClosed || toolEditingLocked()) {
      this.render();
      return;
    }
    if (!res || !res.ok) {
      this.errorMsg = (res && !res.ok && res.error) || 'Cannot start the phone receiver: no response';
      this.render();
      return;
    }
    this.showPhoneLink(res);
    this.phonePanel.style.display = 'flex';
    this.render();
  }

  /** QR code of the primary (Bonjour) URL, the URL and the LAN IP fallback URL. */
  private showPhoneLink(res: { url: string; addresses?: string[] }) {
    this.phoneStatus.textContent = 'Waiting for photo\u2026';
    if (res.url == this.phoneSessionUrl) return;
    this.phoneSessionUrl = res.url;
    this.phoneQr.innerHTML = qrToSvg(encodeQr(res.url, {ecLevel: 'M'}), {label: 'Phone upload link'});
    this.phoneUrl.textContent = res.url;
    const ip = res.addresses?.find(a => a != res.url) ?? '';
    this.phoneIp.textContent = ip;
    this.phoneIp.style.display = ip ? '' : 'none';
  }

  /** Imports a photo accepted by {@link receivePhonePhoto} through the [R269] path. */
  acceptPhonePhoto(photo: PhonePhoto) {
    const panelOpen = this.phonePanel.style.display != 'none';
    if (panelOpen) this.phoneStatus.textContent = 'Recognizing\u2026';
    void this.importFromPhoto(phonePhotoToFile(photo)).finally(() => {
      if (panelOpen) this.closePhonePanel();
    });
  }

  private closePhonePanel() {
    this.phonePanel.style.display = 'none';
  }

  private duplicateSelected() {
    if (toolEditingLocked()) return;
    this.flushAutoSave();
    let sourceName = 'Custom holder';
    let sourceStyle: ToolHolder['style'] = 'custom';
    let sourceBody: HolderSegment[] = [];
    let sourceFlange: HolderFlange | undefined = 'CAT40';
    if (this.draft) {
      sourceName = this.draft.name.trim() || 'Custom holder';
      sourceStyle = this.draft.style ?? 'custom';
      const parsed = parseDraftSegments(this.draft.body);
      const rawFull = parsed.segments.length > 0
          ? withFlange(parsed.segments, this.draft.flange)
          : withFlange([{heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'}], this.draft.flange);
      const split = splitFlange(rawFull);
      sourceBody = split.body;
      sourceFlange = split.flange;
    } else {
      const h = getToolHolder(this.selectedId);
      if (!h) return;
      sourceName = h.name;
      sourceStyle = h.style ?? 'custom';
      const split = splitFlange(h.segments);
      sourceBody = split.body;
      sourceFlange = split.flange;
    }
    const existingIds = getToolHolders().map(h => h.id);
    const copyName = `${sourceName} copy`;
    const id = slugifyHolderId(copyName, existingIds);
    this.selectedId = id;
    this.selectedSegIdx = 0;
    this.pendingCameraReset = true;
    this.errorMsg = '';
    this.draft = {
      id,
      name: copyName,
      style: sourceStyle,
      isNew: true,
      flange: sourceFlange,
      body: toDraftRows(sourceBody),
    };
    this.render();
    this.flushAutoSave();
  }

  private clearAutoSaveTimer() {
    if (this.autoSaveTimer !== null) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
  }

  private scheduleAutoSave() {
    this.clearAutoSaveTimer();
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null;
      void this.persistDraft();
    }, 250);
  }

  private flushAutoSave() {
    this.clearAutoSaveTimer();
    void this.persistDraft();
  }

  private async persistDraft() {
    if (toolEditingLocked() || !this.draft) return;
    if (this.saveInFlight) {
      this.saveQueued = true;
      return;
    }
    const draft = this.draft;
    const name = draft.name.trim();
    if (!name) {
      this.errorMsg = 'Enter a holder name.';
      this.updateErrorBanner();
      return;
    }
    const parsed = parseDraftSegments(draft.body);
    if (parsed.error) {
      this.errorMsg = parsed.error;
      this.updateErrorBanner();
      return;
    }
    const fullSegments = withFlange(parsed.segments, draft.flange);
    this.saveInFlight = true;
    this.savingOwnDraft = true;
    try {
      const res = await saveToolHolder({
        id: draft.id,
        name,
        style: draft.style ?? 'custom',
        segments: fullSegments,
      });
      if (!res.ok) {
        if (this.draft === draft) {
          this.errorMsg = res.error;
          this.updateErrorBanner();
        }
        return;
      }
      if (this.draft === draft) {
        this.errorMsg = '';
        draft.isNew = false;
        this.selectedId = res.holder.id;
        this.updateErrorBanner();
        this.renderList();
      }
    } finally {
      this.savingOwnDraft = false;
      this.saveInFlight = false;
      if (this.saveQueued) {
        this.saveQueued = false;
        void this.persistDraft();
      }
    }
  }

  private dropboxActionAllowed(): boolean {
    return !toolEditingLocked() && !this.dropboxBusy && dropbox.connected() && !this.dialogClosed;
  }

  private showNotice(text: string) {
    this.noticeMsg = text;
    messages.info(text);
  }

  /** `Export` ([R294]): the whole library to `/TouchNC/holders.json`, replacing the earlier export. */
  private async exportToDropbox() {
    if (!this.dropboxActionAllowed()) return;
    this.errorMsg = '';
    this.noticeMsg = '';
    if (this.autoSaveTimer !== null) this.flushAutoSave();  // a pending rename lands in the library at once
    this.dropboxBusy = 'export';
    this.render();
    try {
      const holders = getToolHolders();
      await exportHoldersToDropbox(dropbox, holders);
      this.showNotice(`Exported ${holderCount(holders.length)} to Dropbox`);
    } catch (err) {
      this.errorMsg = `Cannot export holders to Dropbox: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.dropboxBusy = null;
      if (!this.dialogClosed) this.render();
    }
  }

  /** `Import` ([R295]): downloads, validates, confirms, then merges by ID (nothing is deleted). */
  private async importFromDropbox() {
    if (!this.dropboxActionAllowed()) return;
    this.dropboxBusy = 'import';
    this.errorMsg = '';
    this.noticeMsg = '';
    this.render();
    let holders;
    try {
      holders = await fetchHoldersFromDropbox(dropbox);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errorMsg = err instanceof DropboxError ? `Cannot import holders from Dropbox: ${msg}` : msg;
      return;
    } finally {
      this.dropboxBusy = null;
      if (!this.dialogClosed) this.render();
    }
    if (this.dialogClosed || toolEditingLocked()) return;
    const replaced = holders.filter(h => getToolHolder(h.id)).length;
    const text = `Import ${holderCount(holders.length)} from Dropbox?`
        + (replaced ? ` ${replaced} will replace existing holders with the same ID.` : '');
    new ConfirmDialog(text, () => void this.applyImport(holders),
        {title: 'Import holders', confirmLabel: 'Import', cancelLabel: 'Cancel', danger: replaced > 0});
  }

  private async applyImport(holders: ToolHolder[]) {
    if (this.dialogClosed || toolEditingLocked()) return;
    if (this.autoSaveTimer !== null) this.flushAutoSave();  // a pending rename lands first; imported holders win
    const res = await importToolHolders(holders);
    if (this.dialogClosed) return;
    if (!res.ok) {
      this.errorMsg = `Cannot import holders from Dropbox: ${res.error}`;
      this.render();
      return;
    }
    if (getToolHolder(this.selectedId)) {
      // reload so an imported replacement shows (and a queued auto-save writes the imported holder)
      this.loadDraftForSelection();
      this.pendingCameraReset = true;
    } else if (!this.draft) {
      this.selectedId = getToolHolders()[0]?.id ?? '';
      this.loadDraftForSelection();
      this.pendingCameraReset = true;
    }
    this.errorMsg = '';
    this.showNotice(`Imported ${holderCount(holders.length)} (${res.replaced} replaced)`);
    this.render();
  }

  private async deleteDraft() {
    if (toolEditingLocked() || !this.draft) return;
    this.clearAutoSaveTimer();
    this.saveQueued = false;
    const id = this.draft.id;
    const wasNew = this.draft.isNew;
    this.draft = null;
    this.errorMsg = '';
    // [R286] Any holder can be deleted; tool slots using it fall back to no holder.
    if (!wasNew || getToolHolder(id)) {
      await deleteToolHolder(id);
    }
    this.selectedId = getToolHolders()[0]?.id ?? '';
    this.pendingCameraReset = true;
    this.loadDraftForSelection();
    this.render();
  }

  private render() {
    const locked = toolEditingLocked();
    this.newBtn.disabled = locked;
    this.photoBtn.disabled = locked || this.photoBusy;
    this.photoBtn.classList.toggle(iconBtnBusyClass.name, this.photoBusy);
    this.photoBtn.title = this.photoBusy ? 'Analyzing\u2026' : 'Import a holder from a side photo';
    this.dupBtn.disabled = locked || !this.draft;
    this.delBtn.disabled = locked || !this.draft;
    // [R294] [R295] Dropbox sync: needs a connected account; one transfer at a time
    const connected = dropbox.connected();
    const syncBtn = (btn: HTMLButtonElement, kind: 'export' | 'import', idle: string, busy: string) => {
      btn.disabled = locked || !connected || this.dropboxBusy != null;
      btn.classList.toggle(iconBtnBusyClass.name, this.dropboxBusy == kind);
      btn.title = this.dropboxBusy == kind ? busy : connected ? idle : CONNECT_DROPBOX_TITLE;
    };
    syncBtn(this.exportBtn, 'export', EXPORT_TITLE, 'Exporting\u2026');
    syncBtn(this.importBtn, 'import', IMPORT_TITLE, 'Importing\u2026');
    if (this.phoneBtn) {
      this.phoneBtn.disabled = locked || this.photoBusy || this.phoneStarting;
      this.phoneCancelBtn.disabled = this.photoBusy;
      if (locked) this.closePhonePanel();
    }
    this.renderList();
    this.renderHeader(locked);
    this.renderInspector(locked);
    this.updateLivePreviewAndError();
  }

  private renderList() {
    // [R286] One flat library list: no predefined/custom sections, every row is editable.
    const items: HTMLElement[] = [];
    const holders = getToolHolders();
    const hasSavedDraft = this.draft != null && holders.some(h => h.id == this.draft!.id);
    for (const h of holders) {
      const displayName = (this.draft && this.draft.id == h.id)
          ? (this.draft.name.trim() || h.name)
          : h.name;
      items.push(this.listRow(h.id, displayName));
    }
    if (this.draft && !hasSavedDraft) {
      items.push(this.listRow(this.draft.id, this.draft.name.trim() || 'Untitled holder'));
    }
    if (items.length == 0) {
      items.push(panel('', emptyHintClass, 'No holders yet'));
    }
    const scrollTop = this.listPane.scrollTop;
    this.listPane.replaceChildren(...items);
    this.listPane.scrollTop = scrollTop;
  }

  private listRow(id: string, name: string): HTMLElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = listRowClass.name;
    row.dataset.holderId = id;
    if (id == this.selectedId) row.classList.add(listRowSelectedClass.name);
    const nameEl = document.createElement('span');
    nameEl.className = listRowNameClass.name;
    nameEl.textContent = name;
    row.append(nameEl);
    row.onclick = () => {
      beep();
      this.selectHolder(id);
    };
    return row;
  }

  private renderHeader(locked: boolean) {
    if (this.draft) {
      const draft = this.draft;
      const nameInput = trackInputFocus(document.createElement('input'));
      nameInput.id = 'tool-holder-name';
      nameInput.type = 'text';
      nameInput.className = settingsInputClass.name;
      nameInput.value = draft.name;
      nameInput.placeholder = 'Holder name';
      nameInput.title = 'Rename holder';
      nameInput.disabled = locked;
      nameInput.oninput = () => {
        draft.name = nameInput.value;
        this.errorMsg = '';
        this.renderList();
        this.updateLivePreviewAndError();
        this.scheduleAutoSave();
      };
      nameInput.onchange = () => this.flushAutoSave();
      nameInput.onblur = () => this.flushAutoSave();

      const nameLbl = document.createElement('label');
      nameLbl.className = settingsLabelClass.name;
      nameLbl.htmlFor = nameInput.id;
      nameLbl.textContent = 'Name';
      this.headerEl.replaceChildren(
          panel('', settingsInputRowClass, [nameLbl, nameInput]),
      );
    } else {
      this.headerEl.replaceChildren(panel('', emptyHintClass, 'Select a holder'));
    }
  }

  private renderInspector(locked: boolean) {
    if (!this.draft) {
      this.inspectorEl.replaceChildren(panel('', emptyHintClass, 'Select a holder'));
      return;
    }
    const draft = this.draft;
    const bodyCount = draft.body.length;
    if (bodyCount > 0) {
      this.selectedSegIdx = Math.max(0, Math.min(this.selectedSegIdx, bodyCount - 1));
    } else {
      this.selectedSegIdx = 0;
    }

    const children: HTMLElement[] = [];

    // 1. Spindle mount row: parametric flange type ([R287])
    const flangeSel = selectField({
      id: 'tool-holder-flange',
      options: [{value: '', label: 'None'}, ...HOLDER_FLANGES.map(f => ({value: f, label: f}))],
      value: draft.flange ?? '',
      disabled: locked,
      title: 'Spindle taper flange (CAT: ASME B5.50, BT: MAS 403)',
      ariaLabel: 'Spindle mount',
      css: selectInlineClass,
      onChange: val => {
        if (toolEditingLocked() || !this.draft) return;
        this.draft.flange = parseFlange(val);
        this.errorMsg = '';
        this.renderInspector(toolEditingLocked());
        this.renderList();
        this.updateLivePreviewAndError();
        this.flushAutoSave();
      },
    });
    children.push(selectRow('Spindle mount', flangeSel));

    // 2. Body segment pills, numbered from the flange face down to the nose ([R290])
    const topName = draft.flange ? 'below the flange' : 'top';
    const pillsRow = segmentedControl({
      id: 'tool-holder-seg-pills',
      variant: 'pills',
      css: segPillsClass,
      ariaLabel: 'Holder segments',
      options: Array.from({length: bodyCount}, (_, i) => ({
        value: String(i),
        label: String(i + 1),
        title: i == bodyCount - 1 ? `Segment ${i + 1} (nose)` : i == 0 ? `Segment 1 (${topName})` : `Segment ${i + 1}`,
        dataset: {segPill: String(i)},
      })),
      value: String(this.selectedSegIdx),
      onSelect: val => this.selectSegment(Number(val)),
    });
    // Segment actions ([R291]) as icon buttons right after the pills
    const segIcon = (i: Icon) => svgIcon(i, '1.25em', '1.25em');
    const addBtn = button('tool-holder-add-segment', segIcon(Icon.plus), 'Add a segment below the nose segment',
        () => this.addSegment(), '', segIconBtnClass);
    addBtn.disabled = locked;
    const rmBtn = button('tool-holder-remove-segment', segIcon(Icon.trash),
        'Remove the selected segment; the segment below grows up to fill its place', () => this.removeSegment(),
        '', segIconBtnClass);
    rmBtn.disabled = locked || draft.body.length <= 1;
    children.push(panel('', segRowClass, [pillsRow, addBtn, rmBtn]));

    // 3. Selected segment: bottom distance from the flange face, diameters, finish ([R290])
    if (bodyCount > 0) {
      const idx = this.selectedSegIdx;
      const seg = draft.body[idx];
      const faceName = draft.flange ? 'flange face' : 'holder top';
      const numField = (id: string, label: string, title: string, get: () => number,
          commit: (raw: string) => boolean) => {
        const btn = numFieldButton({
          id,
          label,
          title,
          valueText: formatInputNum(get()),
          getNumpadValue: () => formatInputNum(get()),
          type: NumpadType.FLOAT,
          variant: 'inline',
          disabled: locked,
          onBeforeOpen: () => !toolEditingLocked() && this.draft != null,
          onCommit: raw => {
            if (toolEditingLocked() || this.draft !== draft) return;
            const trimmed = raw.trim();
            // Re-entering the shown value keeps the exact mm value (no unit rounding drift).
            if (trimmed == formatInputNum(get()) || !commit(trimmed)) return;
            // Update in place so the controls stay mounted during live edits.
            btn.querySelector('.' + numFieldInlineValueClass.name)!.textContent = formatInputNum(get());
            this.errorMsg = '';
            this.renderList();
            this.updateLivePreviewAndError();
            this.flushAutoSave();
          },
        });
        return btn;
      };

      children.push(
          numField('tool-holder-seg-at', draft.flange ? 'Bottom (from flange)' : 'Bottom (from top)',
              `Distance from the ${faceName} to this segment's bottom end`,
              () => seg.bottomAtMm, raw => this.commitBottomAt(idx, raw)),
          // Top Ø (nearer the flange face) first, matching the flange-down reading order ([R290])
          numField('tool-holder-seg-top', 'Top \u00d8', `Diameter at the end nearer the ${faceName}`,
              () => seg.topDiaMm, raw => this.commitDiameter(idx, 'topDiaMm', raw)),
          numField('tool-holder-seg-bottom', 'Bottom \u00d8', 'Diameter at the end nearer the nose',
              () => seg.bottomDiaMm, raw => this.commitDiameter(idx, 'bottomDiaMm', raw)),
      );

      const finSel = selectField({
        id: 'tool-holder-seg-finish',
        options: HOLDER_FINISHES.map(f => ({value: f, label: FINISH_LABELS[f]})),
        value: seg.finish,
        disabled: locked,
        ariaLabel: 'Finish',
        css: selectInlineClass,
        onChange: val => {
          if (toolEditingLocked()) return;
          seg.finish = val as HolderFinish;
          this.updateLivePreviewAndError();
          this.flushAutoSave();
        },
      });
      children.push(selectRow('Finish', finSel));
    }

    this.inspectorEl.replaceChildren(...children);
  }

  /**
   * Applies a segment's `Bottom (from flange)` ([R290]); every other segment keeps its distance. Shows [M69]
   * and returns false when it is not between the neighbours' distances.
   */
  private commitBottomAt(idx: number, raw: string): boolean {
    const rows = this.draft?.body;
    const x = Number(raw);
    if (!rows?.[idx] || raw == '' || !Number.isFinite(x)) return false;
    const mm = roundMm(currentToMm(x));
    if (roundMm(mm) <= 0) {
      this.errorMsg = `Segment ${idx + 1}: Bottom must be more than 0 mm.`;
      this.updateErrorBanner();
      return false;
    }
    if (!bottomAtError(rows, idx, mm)) {
      rows[idx].bottomAtMm = mm;
      return true;
    }
    // [R290] Moving a bottom past its neighbours absorbs the segments it overruns: segments below
    // whose bottom is no deeper than `mm` (or above, no shallower) are removed, and the next
    // remaining segment keeps its own bottom, so it shrinks (e.g. the nut under an eaten ring).
    const edited = rows[idx];
    const kept = rows.filter((r, j) => j == idx
        || (j > idx && roundMm(r.bottomAtMm - mm) > 0)
        || (j < idx && roundMm(mm - r.bottomAtMm) > 0));
    edited.bottomAtMm = mm;
    rows.splice(0, rows.length, ...kept);
    this.selectedSegIdx = rows.indexOf(edited);
    this.afterSegmentEdit();
    this.viewer3d?.setSelection(this.flipSegmentIndex(this.selectedSegIdx));
    return false;  // the inspector was rebuilt; skip the in-place field update
  }

  private commitDiameter(idx: number, field: 'bottomDiaMm' | 'topDiaMm', raw: string): boolean {
    const seg = this.draft?.body[idx];
    const x = Number(raw);
    if (!seg || raw == '' || !Number.isFinite(x) || x <= 0) return false;
    seg[field] = roundMm(currentToMm(x));
    return true;
  }

  /** `+ Add` ([R291]): a 10 mm segment below the nose segment, continuing its bottom Ø. */
  private addSegment() {
    if (toolEditingLocked() || !this.draft) return;
    const rows = this.draft.body;
    const last = rows[rows.length - 1];
    const dia = last ? last.bottomDiaMm : 32;
    rows.push({
      bottomAtMm: roundMm((last ? last.bottomAtMm : 0) + ADD_SEGMENT_LENGTH_MM),
      bottomDiaMm: dia,
      topDiaMm: dia,
      finish: 'steel',
    });
    this.selectedSegIdx = rows.length - 1;
    this.afterSegmentEdit();
  }

  /**
   * `Remove` ([R291]): deletes the selected segment; every other segment keeps its bottom distance,
   * so the segment below grows up to the bottom of the one above (the nose segment just goes).
   */
  private removeSegment() {
    if (toolEditingLocked() || !this.draft || this.draft.body.length <= 1) return;
    this.draft.body.splice(this.selectedSegIdx, 1);
    this.selectedSegIdx = Math.min(this.selectedSegIdx, this.draft.body.length - 1);
    this.afterSegmentEdit();
  }

  private afterSegmentEdit() {
    this.errorMsg = '';
    this.renderInspector(toolEditingLocked());
    this.renderList();
    this.updateLivePreviewAndError();
    this.flushAutoSave();
  }

  private updateErrorBanner() {
    this.errorEl.textContent = this.errorMsg;
    this.errorEl.style.display = this.errorMsg ? 'block' : 'none';
    if (this.errorMsg) this.noticeMsg = '';
    this.noticeEl.textContent = this.noticeMsg;
    this.noticeEl.style.display = this.noticeMsg ? 'block' : 'none';
  }

  private updateLivePreviewAndError() {
    const {bodyCount, fullSegments} = this.currentBodyInfo();
    // Previews index stored segments bottom-up from the nose; the editor lists them flange-down.
    const clampedSel = bodyCount > 0 ? bodyCount - 1 - Math.max(0, Math.min(this.selectedSegIdx, bodyCount - 1)) : -1;

    if (this.viewer3d) {
      this.viewer3d.setHolder(fullSegments, {
        previewTool: this.previewTool,
        holderName: this.draft?.name,
        bodyCount,
        selectedSegmentIndex: clampedSel,
        resetCamera: this.pendingCameraReset,
      });
      this.pendingCameraReset = false;
    } else {
      this.previewStage.innerHTML = renderHolderProfileSvg(fullSegments, this.previewTool, clampedSel >= 0 ? clampedSel : undefined);
      this.pendingCameraReset = false;
    }

    this.updateErrorBanner();
  }
}

/** Opens the modal Tool Holder Manager dialog (`#tool-holders-dialog`, [U89]). */
export function openToolHolderDialog(initialHolderId?: string, previewTool?: HolderPreviewTool): void {
  new ToolHolderDialog(initialHolderId, previewTool);
}

// ---- Dropbox export/import ([R294], [R295])

const EXPORT_TITLE = 'Export holders to Dropbox';
const IMPORT_TITLE = 'Import holders from Dropbox';
const CONNECT_DROPBOX_TITLE = 'Connect Dropbox in Preferences';
const holderCount = (n: number) => `${n} holder${n == 1 ? '' : 's'}`;

// ---- Phone photos arriving at any time ([R285], [C9])

const PHONE_HINT = 'Scan once with your iPhone camera, then bookmark the page or add it to the Home Screen'
    + ' \u2014 phone and this computer must be on the same Wi-Fi';
const NO_KEY_ERROR = 'Add a Gemini API key in Preferences to import a holder from a photo.';
/** [M68] reasons the phone page shows when TouchNC rejects a photo (HTTP 409). */
export const PHONE_REJECT = {
  locked: 'TouchNC is running a program \u2014 try again later',
  busy: 'Still recognizing the previous photo',
  dialog: 'Close the open dialog in TouchNC and try again',
  noKey: 'Set the Gemini API key in TouchNC Preferences',
} as const;

let activeDialog: ToolHolderDialog | null = null;
let phonePhotoUnsubscribe: (() => void) | null = null;

/**
 * Accepts or rejects a phone photo: imported in the open [U89], or [U89] opens first (modal over
 * whatever is shown); rejected while tool editing is locked, an import runs, another dialog is
 * open, or no Gemini API key is set ([M66] shows in [U89] then).
 */
export function receivePhonePhoto(photo: PhonePhoto): PhonePhotoVerdict {
  if (toolEditingLocked()) return {ok: false, reason: PHONE_REJECT.locked};
  if (activeDialog?.isPhotoBusy()) return {ok: false, reason: PHONE_REJECT.busy};
  if (!activeDialog && getActiveModal() != null) return {ok: false, reason: PHONE_REJECT.dialog};
  const dlg = activeDialog ?? new ToolHolderDialog();
  if (!preferences.geminiApiKey()) {
    dlg.showError(NO_KEY_ERROR);
    return {ok: false, reason: PHONE_REJECT.noKey};
  }
  dlg.acceptPhonePhoto(photo);
  return {ok: true};
}

/** Subscribes to phone photos for the app's lifetime (Electron only); returns the unsubscribe. */
export function initPhoneCapture(): () => void {
  const bridge = phoneCaptureBridge();
  if (bridge && !phonePhotoUnsubscribe) {
    phonePhotoUnsubscribe = bridge.onPhoto(photo => receivePhonePhoto(photo));
  }
  return () => {
    phonePhotoUnsubscribe?.();
    phonePhotoUnsubscribe = null;
  };
}

// ---- Styles

const dialogBoxClass = cssClass("toolHoldersDialogBox", css`
  width: min(94vw, 880px);
  max-height: calc(100vh - 24px);
`)

const bodyClass = cssClass("toolHoldersBody", css`
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  gap: 16px;
  min-height: 0;
  height: min(460px, calc(100vh - 155px));
  max-height: calc(100vh - 155px);
  overflow: hidden;
  position: relative;
`)

// Phone capture panel ([R285], [P10]): borderless overlay over the dialog body.
const phonePanelClass = cssClass("toolHoldersPhonePanel", css`
  position: absolute;
  inset: 0;
  z-index: 5;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: var(--panel-bg);
  text-align: center;
`)

const phoneQrClass = cssClass("toolHoldersPhoneQr", css`
  width: min(260px, 60vh);
  height: min(260px, 60vh);
  border-radius: var(--radius-md);
  overflow: hidden;
`)

cssClass("toolHoldersPhoneQr svg", css`
  display: block;
  width: 100%;
  height: 100%;
`)

const phoneUrlClass = cssClass("toolHoldersPhoneUrl", css`
  font-size: 0.75em;
  color: var(--muted);
  font-family: ui-monospace, Menlo, monospace;
  word-break: break-all;
  user-select: text;
`)

const phoneHintClass = cssClass("toolHoldersPhoneHint", css`
  font-size: var(--text-small);
  max-width: 34em;
`)

const phoneLinksClass = cssClass("toolHoldersPhoneLinks", css`
  display: flex;
  gap: 8px;
`)

cssClass("toolHoldersPhoneLinks .btn", css`
  min-width: 160px;
  padding: 0 24px;
`)

const phoneStatusClass = cssClass("toolHoldersPhoneStatus", css`
  font-size: var(--text-small);
  font-weight: 600;
  color: var(--accent-text);
  min-height: 1.4em;
`)

const listPaneClass = cssClass("toolHoldersListPane", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
`)

const listActionsClass = cssClass("toolHoldersListActions", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 4px;
`)

const listActionsRowClass = cssClass("toolHoldersListActionsRow", css`
  display: flex;
  gap: 6px;
`)

const iconBtnClass = cssClass("toolHoldersIconBtn", css`
  flex: 1 1 0;
  min-width: 0;
  height: var(--ctrl-md);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
`)

globalCss('@keyframes toolHoldersPulse', css`
  from { opacity: 1; }
  to { opacity: 0.45; }
`);

const iconBtnBusyClass = cssClass("toolHoldersIconBtnBusy", css`
  animation: toolHoldersPulse 1s ease-in-out infinite alternate;
`)


const listClass = cssClass("toolHoldersList", css`
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  min-height: 0;
  flex: 1;
`)

const listRowClass = cssClass("toolHoldersListRow", css`
  display: flex;
  align-items: center;
  width: 100%;
  padding: 5px 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: var(--menu-bg);
  color: var(--text);
  font-size: var(--text-small);
  cursor: pointer;
  text-align: left;
  box-sizing: border-box;
`)

const listRowSelectedClass = cssClass("toolHoldersListRowSelected", css`
  border-color: var(--accent);
  background: var(--btn-on-bg);
`)

const listRowNameClass = cssClass("toolHoldersListRowName", css`
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
`)

const detailClass = cssClass("toolHoldersDetail", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  min-height: 0;
`)

const detailHeaderClass = cssClass("toolHoldersDetailHeader", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
`)

const errorClass = cssClass("toolHoldersError", css`
  display: none;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  border: 1px solid var(--danger);
  color: var(--msg-error);
  font-size: 0.9em;
  text-align: left;
`)

const noticeClass = cssClass("toolHoldersNotice", css`
  display: none;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--success-soft);
  border: 1px solid var(--success);
  color: var(--msg-info);
  font-size: 0.9em;
  text-align: left;
`)

const workspaceClass = cssClass("toolHoldersWorkspace", css`
  display: grid;
  grid-template-columns: minmax(220px, 1fr) minmax(260px, 1fr);
  gap: 12px;
  flex: 1;
  min-height: 0;
`)

const previewWrapClass = cssClass("toolHoldersPreview", css`
  display: flex;
  flex-direction: column;
  background: var(--viewer-bg);
  border-radius: var(--radius-md);
  min-height: 0;
  min-width: 0;
  overflow: hidden;
`)

const previewStageClass = cssClass("toolHoldersPreviewStage", css`
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
`)

cssClass("toolHoldersPreviewStage svg polygon[data-segment]", css`
  cursor: pointer;
`)

const inspectorClass = cssClass("toolHoldersInspector", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
`)

// Right column ([U89]): name row, holder actions, then the segment inspector, without boxes ([P10]).
const sideClass = cssClass("toolHoldersSide", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
`)

// Inline-labelled rows like the Settings / Tools page fields; `--card-header` because the dialog
// surface already is `--card-bg`.
cssClass("toolHoldersSide .numFieldInline:not(:disabled), .toolHoldersSide .selectRow:not(:has(select:disabled)), "
    + ".toolHoldersSide .settingsInputRow:not(:has(input:disabled))", css`
  background: var(--card-header);
`)

cssClass("toolHoldersSide .numFieldInline:hover:not(:disabled), "
    + ".toolHoldersSide .selectRow:hover:not(:has(select:disabled)), "
    + ".toolHoldersSide .settingsInputRow:hover:not(:has(input:disabled))", css`
  background: var(--menu-hover);
`)

// One wrapping flow: the numbered pills, then + / trash right after the last pill
const segRowClass = cssClass("toolHoldersSegRow", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
`)

const segPillsClass = cssClass("toolHoldersSegPills", css`
  display: contents;
`)

const segIconBtnClass = cssClass("toolHoldersSegIconBtn", css`
  width: var(--ctrl-md);
  height: var(--ctrl-md);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
`)

cssClass("toolHoldersSegPills .segPillBtn", css`
  min-width: var(--ctrl-md);
  height: var(--ctrl-md);
  padding: 0 12px;
  font-size: var(--text-md);
  border-radius: var(--radius-sm);
  border: 1px solid var(--card-border);
  background: var(--menu-bg);
  font-variant-numeric: tabular-nums;
`)

cssClass("toolHoldersSegPills .segPillBtn.btnOn", css`
  border-color: #38bdf8;
  background: rgba(56, 189, 248, 0.18);
  color: #38bdf8;
`)

const emptyHintClass = cssClass("toolHoldersEmptyHint", css`
  color: var(--muted);
  font-size: 0.85em;
  padding: 6px 4px;
  text-align: left;
`)
