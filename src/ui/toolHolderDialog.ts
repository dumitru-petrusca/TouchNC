import {panel, trackInputFocus} from './ui';
import {button} from './button';
import {beep} from './feedback';
import {btnDangerClass, btnPrimaryClass, css, cssClass} from './commonStyles';
import {numFieldButton, segmentedControl, selectField} from './controls';
import {NumpadType} from './numpad';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {toolEditingLocked} from './toolAccess';
import {preferences} from '../config/preferences';
import {currentToMm, isInchMode, mmToCurrent, mmToDisplay} from '../machine/modal';
import {connectionChannel, modalChannel, statusReportChannel, toolTableChannel} from '../events/eventbus';
import {
  deleteCustomHolder, getCustomHolders, getToolHolder, getToolHolders, saveCustomHolder,
} from '../machine/tools';
import {
  HOLDER_FINISHES, HolderFinish, holderMaxDiameter, HolderSegment, holderTotalHeight,
  PREDEFINED_HOLDERS, sanitizeHolderSegment, slugifyHolderId, splitCat40Flange, ToolHolder,
  withCat40Flange,
} from '../machine/toolHolders';
import {extractHolderFromPhoto, preparePhotoForGemini} from '../machine/holderFromPhoto';
import {PhoneCaptureStart, PhonePhoto, phoneCaptureBridge, phonePhotoToFile} from './phoneCapture';
import {encodeQr, qrToSvg} from './qrCode';
import {buildPreviewToolModel, HolderPreviewTool, ToolHolderViewer3D} from './toolHolderViewer3d';
import {shankDiameterOf} from '../toolpath/gcodeModel';

export type {HolderPreviewTool};

/**
 * Tool holder manager dialog (`#tool-holders-dialog`, [U89], [R258], [R259]):
 * - Browse predefined standard holders (read-only, cloneable via Duplicate) and custom holders.
 * - Interactive 3D revolved preview (falling back to clickable 2D SVG when WebGL is unavailable)
 *   showing tool + stickout + revolved holder segments shaded by finish, with tap-to-select segments.
 * - Separate CAT40 V-flange mount toggle and focused single-segment inspector in active units (mm/in).
 */

interface DraftSegment {
  heightStr: string;
  bottomDiaStr: string;
  topDiaStr: string;
  finish: HolderFinish;
}

interface HolderDraft {
  id: string;
  name: string;
  style?: ToolHolder['style'];
  isNew: boolean;
  cat40: boolean;
  body: DraftSegment[];
}

const FINISH_LABELS: Record<HolderFinish, string> = {
  nut: 'Nut',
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

function toDraftSegment(s: HolderSegment): DraftSegment {
  return {
    heightStr: formatInputNum(s.heightMm),
    bottomDiaStr: formatInputNum(s.bottomDiameterMm),
    topDiaStr: formatInputNum(s.topDiameterMm),
    finish: s.finish ?? 'steel',
  };
}

function parseDraftSegments(draftSegs: DraftSegment[]): { segments: HolderSegment[]; error?: string } {
  if (draftSegs.length == 0) {
    return {segments: [], error: 'Add at least one holder segment.'};
  }
  const out: HolderSegment[] = [];
  for (let i = 0; i < draftSegs.length; i++) {
    const d = draftSegs[i];
    const h = Number(d.heightStr.trim());
    const b = Number(d.bottomDiaStr.trim());
    const t = Number(d.topDiaStr.trim());
    if (!Number.isFinite(h) || h <= 0 || !Number.isFinite(b) || b <= 0 || !Number.isFinite(t) || t <= 0) {
      return {segments: [], error: `Segment ${i + 1}: height and diameters must be greater than 0.`};
    }
    const seg = sanitizeHolderSegment({
      heightMm: currentToMm(h),
      bottomDiameterMm: currentToMm(b),
      topDiameterMm: currentToMm(t),
      finish: d.finish,
    });
    if (!seg) {
      return {segments: [], error: `Segment ${i + 1}: dimensions out of range.`};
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
    } else if (s.finish == 'nut') {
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
  private readonly previewWrap = panel('tool-holder-preview', previewWrapClass);
  private readonly previewStage = panel('', previewStageClass);
  private readonly previewDimEl = panel('', previewDimClass);
  private readonly inspectorEl = panel('tool-holder-inspector', inspectorClass);
  private readonly previewTool?: HolderPreviewTool;
  private readonly newBtn: HTMLButtonElement;
  private readonly photoBtn: HTMLButtonElement;
  private readonly photoInput: HTMLInputElement;
  // Phone capture ([R285]): only with the Electron bridge
  private readonly phone = phoneCaptureBridge();
  private readonly phoneBtn: HTMLButtonElement | null = null;
  private readonly phonePanel = panel('tool-holder-phone-panel', phonePanelClass);
  private readonly phoneQr = panel('tool-holder-phone-qr', phoneQrClass);
  private readonly phoneUrl = panel('tool-holder-phone-url', phoneUrlClass);
  private readonly phoneStatus = panel('tool-holder-phone-status', phoneStatusClass);
  private phoneUnsubscribe: (() => void) | null = null;
  private phoneSessionUrl = '';
  private phoneStarting = false;
  private dialogClosed = false;

  private selectedId: string;
  private selectedSegIdx = 0;
  private draft: HolderDraft | null = null;
  private errorMsg = '';
  private photoBusy = false;
  private photoAbort: AbortController | null = null;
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
        : (PREDEFINED_HOLDERS.find(h => h.id == 'er16')?.id ?? PREDEFINED_HOLDERS[0].id);
    this.loadDraftForSelection();

    // Persistent workspace containers so 3D camera orbit/zoom survives live segment edits
    const captionBar = panel('', previewCaptionClass, [this.previewDimEl]);
    this.previewWrap.append(this.previewStage, captionBar);
    this.previewStage.addEventListener('click', this.onSvgClick);

    const workspace = panel('', workspaceClass, [this.previewWrap, this.inspectorEl]);
    this.detailPane.append(this.headerEl, this.errorEl, workspace);

    this.newBtn = button('tool-holder-new', '+ New', 'Create a new custom holder', () => this.createNew());
    this.photoBtn = button('tool-holder-from-photo', 'Photo', 'Import custom holder from a side photo', () => this.requestPhotoImport());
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
      this.phoneBtn = button('tool-holder-from-phone', 'Phone', 'Take the holder photo with your phone',
          () => void this.requestPhoneCapture());
      this.newBtn.classList.add(newWideClass.name);
      this.phonePanel.append(
          this.phoneQr,
          this.phoneUrl,
          panel('', phoneHintClass,
              'Scan with your iPhone camera \u2014 phone and this computer must be on the same Wi-Fi'),
          this.phoneStatus,
          dialogButton('tool-holder-phone-done', 'Done', () => this.closePhonePanel()),
      );
      this.phonePanel.style.display = 'none';
    }
    const headerActions = panel('', listHeaderActionsClass,
        [this.photoBtn, ...(this.phoneBtn ? [this.phoneBtn] : []), this.newBtn, this.photoInput]);
    const listWrap = panel('tool-holders-list-pane', listPaneClass, [
      panel('', listHeaderClass, [panel('', listTitleClass, 'Library'), headerActions]),
      this.listPane,
    ]);
    const body = panel('tool-holders-body', bodyClass, [listWrap, this.detailPane]);
    if (this.phone) body.append(this.phonePanel);

    const onUpdate = () => {
      if (this.savingOwnDraft) return;
      this.render();
    };
    const onModal = (e: { unitsChanged(): boolean }) => {
      if (e.unitsChanged()) {
        if (this.draft && !this.draft.isNew) {
          this.loadDraftForSelection(true);
        }
        this.render();
      }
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
        this.stopPhoneSession();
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
    this.initViewer3D();
    this.render();
  }

  private initViewer3D() {
    if (this.viewer3d || this.viewer3dUnavailable) return;
    try {
      this.viewer3d = new ToolHolderViewer3D(this.previewStage, {
        onSelectSegment: (idx) => this.selectSegment(idx),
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
      this.selectSegment(idx);
    }
  };

  private loadDraftForSelection(preserveSegmentIndex = false) {
    this.errorMsg = '';
    const h = getToolHolder(this.selectedId);
    if (h && !h.predefined) {
      const {body, cat40} = splitCat40Flange(h.segments);
      this.draft = {
        id: h.id,
        name: h.name,
        style: h.style ?? 'custom',
        isNew: false,
        cat40,
        body: body.map(toDraftSegment),
      };
      this.selectedSegIdx = preserveSegmentIndex ? Math.max(0, Math.min(this.selectedSegIdx, Math.max(0, body.length - 1))) : 0;
    } else {
      this.draft = null;
      const bodyLen = h ? splitCat40Flange(h.segments).body.length : 0;
      this.selectedSegIdx = preserveSegmentIndex ? Math.max(0, Math.min(this.selectedSegIdx, Math.max(0, bodyLen - 1))) : 0;
    }
  }

  private currentBodyInfo(): { bodyCount: number; cat40: boolean; fullSegments: HolderSegment[] } {
    if (this.draft) {
      const parsed = parseDraftSegments(this.draft.body);
      const fullSegments = parsed.segments.length > 0
          ? withCat40Flange(parsed.segments, this.draft.cat40)
          : [];
      return {bodyCount: this.draft.body.length, cat40: this.draft.cat40, fullSegments};
    }
    const h = getToolHolder(this.selectedId);
    if (!h) return {bodyCount: 0, cat40: false, fullSegments: []};
    const {body, cat40} = splitCat40Flange(h.segments);
    return {bodyCount: body.length, cat40, fullSegments: h.segments};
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
      this.viewer3d.setSelection(this.selectedSegIdx);
    } else {
      this.updateLivePreviewAndError();
    }
  }

  private createNew() {
    if (toolEditingLocked()) return;
    this.flushAutoSave();
    const existingIds = getToolHolders().map(h => h.id);
    const customNames = new Set(getCustomHolders().map(h => h.name));
    let name = 'Custom holder';
    for (let i = 2; customNames.has(name); i++) name = `Custom holder ${i}`;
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
      cat40: true,
      body: [
        toDraftSegment({heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'}),
        toDraftSegment({heightMm: 25, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'dark'}),
      ],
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
        cat40: extracted.cat40,
        body: extracted.segments.map(toDraftSegment),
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

  /** Opens the phone QR panel, starting (or reusing) the LAN receiver session ([R285]). */
  private async requestPhoneCapture() {
    if (!this.phone || toolEditingLocked() || this.photoBusy || this.phoneStarting) return;
    if (!preferences.geminiApiKey()) {
      this.errorMsg = 'Add a Gemini API key in Preferences to import a holder from a photo.';
      this.updateErrorBanner();
      return;
    }
    this.errorMsg = '';
    this.updateErrorBanner();
    if (!this.phoneUnsubscribe) {
      this.phoneUnsubscribe = this.phone.onPhoto(photo => this.onPhonePhoto(photo));
    }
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
      this.stopPhoneSession();
      return;
    }
    if (!res || !res.ok) {
      this.errorMsg = (res && !res.ok && res.error) || 'Cannot start the phone receiver: no response';
      this.render();
      return;
    }
    if (res.url != this.phoneSessionUrl) {
      this.phoneSessionUrl = res.url;
      this.phoneQr.innerHTML = qrToSvg(encodeQr(res.url, {ecLevel: 'M'}), {label: 'Phone upload link'});
      this.phoneUrl.textContent = res.url;
    }
    this.phoneStatus.textContent = 'Waiting for photo\u2026';
    this.phonePanel.style.display = 'flex';
    this.render();
  }

  private onPhonePhoto(photo: PhonePhoto) {
    if (this.dialogClosed || !photo) return;
    const panelOpen = this.phonePanel.style.display != 'none';
    if (panelOpen) this.phoneStatus.textContent = 'Photo received \u2014 recognizing\u2026';
    void this.importFromPhoto(phonePhotoToFile(photo)).finally(() => {
      if (panelOpen) this.closePhonePanel();
    });
  }

  private closePhonePanel() {
    this.phonePanel.style.display = 'none';
  }

  /** Closes the panel and stops the receiver; the next `Phone` tap starts a new session. */
  private stopPhoneSession() {
    if (!this.phone) return;
    this.closePhonePanel();
    this.phoneUnsubscribe?.();
    this.phoneUnsubscribe = null;
    this.phoneSessionUrl = '';
    void this.phone.stop().catch(() => undefined);
  }

  private duplicateSelected() {
    if (toolEditingLocked()) return;
    this.flushAutoSave();
    let sourceName = 'Custom holder';
    let sourceStyle: ToolHolder['style'] = 'custom';
    let sourceBody: HolderSegment[] = [];
    let sourceCat40 = true;
    if (this.draft) {
      sourceName = this.draft.name.trim() || 'Custom holder';
      sourceStyle = this.draft.style ?? 'custom';
      const parsed = parseDraftSegments(this.draft.body);
      const rawFull = parsed.segments.length > 0
          ? withCat40Flange(parsed.segments, this.draft.cat40)
          : withCat40Flange([{heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'}], this.draft.cat40);
      const split = splitCat40Flange(rawFull);
      sourceBody = split.body;
      sourceCat40 = split.cat40;
    } else {
      const h = getToolHolder(this.selectedId);
      if (!h) return;
      sourceName = h.name;
      sourceStyle = h.style ?? 'custom';
      const split = splitCat40Flange(h.segments);
      sourceBody = split.body;
      sourceCat40 = split.cat40;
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
      cat40: sourceCat40,
      body: sourceBody.map(toDraftSegment),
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
    const fullSegments = withCat40Flange(parsed.segments, draft.cat40);
    this.saveInFlight = true;
    this.savingOwnDraft = true;
    try {
      const res = await saveCustomHolder({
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

  private async deleteDraft() {
    if (toolEditingLocked() || !this.draft) return;
    this.clearAutoSaveTimer();
    this.saveQueued = false;
    const id = this.draft.id;
    const wasNew = this.draft.isNew;
    this.draft = null;
    this.errorMsg = '';
    if (!wasNew || getCustomHolders().some(h => h.id == id)) {
      await deleteCustomHolder(id);
    }
    const remaining = getCustomHolders();
    this.selectedId = remaining[0]?.id ?? PREDEFINED_HOLDERS[0].id;
    this.pendingCameraReset = true;
    this.loadDraftForSelection();
    this.render();
  }

  private render() {
    const locked = toolEditingLocked();
    this.newBtn.disabled = locked;
    this.photoBtn.disabled = locked || this.photoBusy;
    this.photoBtn.textContent = this.photoBusy ? 'Analyzing\u2026' : 'Photo';
    if (this.phoneBtn) {
      this.phoneBtn.disabled = locked || this.photoBusy || this.phoneStarting;
      if (locked && (this.phoneUnsubscribe || this.phoneSessionUrl)) this.stopPhoneSession();
    }
    this.renderList();
    this.renderHeader(locked);
    this.renderInspector(locked);
    this.updateLivePreviewAndError();
  }

  private renderList() {
    const items: HTMLElement[] = [];
    const custom = getCustomHolders();

    items.push(panel('', sectionLabelClass, 'Predefined'));
    for (const h of PREDEFINED_HOLDERS) {
      items.push(this.listRow(h.id, h.name));
    }

    items.push(panel('', sectionLabelClass, 'Custom'));
    const hasSavedDraft = this.draft != null && custom.some(h => h.id == this.draft!.id);
    if (this.draft && !hasSavedDraft) {
      const label = this.draft.name.trim() || 'Untitled holder';
      items.push(this.listRow(this.draft.id, label));
    }
    if (custom.length == 0 && !this.draft) {
      items.push(panel('', emptyHintClass, 'No custom holders yet'));
    } else {
      for (const h of custom) {
        const displayName = (this.draft && this.draft.id == h.id)
            ? (this.draft.name.trim() || h.name)
            : h.name;
        items.push(this.listRow(h.id, displayName));
      }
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
      nameInput.className = nameInputClass.name;
      nameInput.value = draft.name;
      nameInput.placeholder = 'Holder name';
      nameInput.title = 'Rename custom holder';
      nameInput.disabled = locked;
      nameInput.oninput = () => {
        draft.name = nameInput.value;
        this.errorMsg = '';
        this.renderList();
        this.updateErrorBanner();
        this.scheduleAutoSave();
      };
      nameInput.onchange = () => this.flushAutoSave();
      nameInput.onblur = () => this.flushAutoSave();

      const dupBtn = button('tool-holder-duplicate', 'Duplicate', 'Duplicate this holder', () => this.duplicateSelected());
      dupBtn.disabled = locked;
      const delBtn = button('tool-holder-delete', 'Delete', 'Delete this custom holder', () => { void this.deleteDraft(); }, '', btnDangerClass);
      delBtn.disabled = locked;

      this.headerEl.replaceChildren(nameInput, dupBtn, delBtn);
    } else {
      const h = getToolHolder(this.selectedId);
      if (!h) {
        this.headerEl.replaceChildren(panel('', emptyHintClass, 'Select a holder'));
        return;
      }
      const titleEl = panel('', detailTitleClass, h.name);
      const badge = panel('', readonlyBadgeClass, 'Predefined');
      const dupBtn = button('tool-holder-duplicate', 'Duplicate', 'Create an editable custom copy', () => this.duplicateSelected(), '', btnPrimaryClass);
      dupBtn.disabled = locked;
      this.headerEl.replaceChildren(titleEl, badge, dupBtn);
    }
  }

  private renderInspector(locked: boolean) {
    const isCustom = this.draft != null;
    const h = isCustom ? undefined : getToolHolder(this.selectedId);
    if (!isCustom && !h) {
      this.inspectorEl.replaceChildren(panel('', emptyHintClass, 'Select a holder'));
      return;
    }

    const predefinedSplit = h ? splitCat40Flange(h.segments) : undefined;
    const bodyCount = isCustom ? this.draft!.body.length : predefinedSplit!.body.length;
    const cat40 = isCustom ? this.draft!.cat40 : predefinedSplit!.cat40;
    if (bodyCount > 0) {
      this.selectedSegIdx = Math.max(0, Math.min(this.selectedSegIdx, bodyCount - 1));
    } else {
      this.selectedSegIdx = 0;
    }

    const children: HTMLElement[] = [];

    // 1. Spindle mount row (CAT40 toggle)
    const cat40Btn = document.createElement('button');
    cat40Btn.id = 'tool-holder-cat40';
    cat40Btn.type = 'button';
    cat40Btn.className = cat40ToggleClass.name;
    if (cat40) cat40Btn.classList.add(cat40ToggleOnClass.name);
    cat40Btn.setAttribute('aria-pressed', String(cat40));
    cat40Btn.textContent = cat40 ? 'CAT40' : 'None';
    cat40Btn.title = isCustom
        ? 'Toggle ASME B5.50 CAT40 V-flange and gauge neck'
        : 'Spindle mount (duplicate holder to customize)';
    cat40Btn.disabled = !isCustom || locked;
    if (isCustom) {
      cat40Btn.onclick = () => {
        if (toolEditingLocked() || !this.draft) return;
        beep();
        this.draft.cat40 = !this.draft.cat40;
        this.errorMsg = '';
        this.renderInspector(toolEditingLocked());
        this.renderList();
        this.updateLivePreviewAndError();
        this.flushAutoSave();
      };
    }
    const mountRow = panel('', inspectorRowClass, [
      panel('', inspectorLabelClass, 'Spindle mount'),
      cat40Btn,
    ]);
    children.push(mountRow);

    // 2. Body segment pills (bottom-up from nose)
    const pillsRow = segmentedControl({
      id: 'tool-holder-seg-pills',
      variant: 'pills',
      css: segPillsClass,
      ariaLabel: 'Holder segments',
      options: Array.from({length: bodyCount}, (_, i) => ({
        value: String(i),
        label: String(i + 1),
        title: i == 0 ? 'Segment 1 (Nose)' : `Segment ${i + 1}`,
        dataset: {segPill: String(i)},
      })),
      value: String(this.selectedSegIdx),
      onSelect: val => this.selectSegment(Number(val)),
    });
    children.push(pillsRow);

    // 3. Selected segment properties
    if (bodyCount > 0) {
      const idx = this.selectedSegIdx;
      const fieldsCard = panel('', segCardClass);

      const form = panel('', segFormClass);

      if (isCustom) {
        const seg = this.draft!.body[idx];
        const addNumField = (id: string, label: string, field: 'heightStr' | 'bottomDiaStr' | 'topDiaStr') => {
          const lbl = document.createElement('label');
          lbl.className = fieldLabelClass.name;
          lbl.htmlFor = id;
          lbl.textContent = label;
          const btn = numFieldButton({
            id,
            valueText: seg[field],
            getNumpadValue: () => seg[field],
            type: NumpadType.FLOAT,
            variant: 'inline',
            align: 'right',
            disabled: locked,
            css: fieldInputClass,
            onBeforeOpen: () => !toolEditingLocked() && this.draft != null,
            onCommit: raw => {
              if (toolEditingLocked() || !this.draft) return;
              const trimmed = raw.trim();
              const x = Number(trimmed);
              if (!Number.isFinite(x) || x <= 0) return;
              seg[field] = trimmed;
              btn.textContent = trimmed;
              this.errorMsg = '';
              this.renderList();
              this.updateLivePreviewAndError();
              this.flushAutoSave();
            },
          });
          form.append(lbl, btn);
        };

        addNumField('tool-holder-seg-height', 'Height', 'heightStr');
        addNumField('tool-holder-seg-bottom', 'Bottom \u00d8', 'bottomDiaStr');
        addNumField('tool-holder-seg-top', 'Top \u00d8', 'topDiaStr');

        const finLbl = document.createElement('label');
        finLbl.className = fieldLabelClass.name;
        finLbl.htmlFor = 'tool-holder-seg-finish';
        finLbl.textContent = 'Finish';
        const finSel = selectField({
          id: 'tool-holder-seg-finish',
          options: HOLDER_FINISHES.map(f => ({value: f, label: FINISH_LABELS[f]})),
          value: seg.finish,
          disabled: locked,
          css: fieldSelectClass,
          onChange: val => {
            seg.finish = val as HolderFinish;
            this.updateLivePreviewAndError();
            this.flushAutoSave();
          },
        });
        form.append(finLbl, finSel);
      } else {
        const seg = predefinedSplit!.body[idx];
        const addReadonlyField = (id: string, label: string, val: string) => {
          const lbl = panel('', fieldLabelClass, label);
          const v = panel(id, fieldReadonlyClass, val);
          form.append(lbl, v);
        };
        addReadonlyField('tool-holder-seg-height', 'Height', formatInputNum(seg.heightMm));
        addReadonlyField('tool-holder-seg-bottom', 'Bottom \u00d8', formatInputNum(seg.bottomDiameterMm));
        addReadonlyField('tool-holder-seg-top', 'Top \u00d8', formatInputNum(seg.topDiameterMm));
        addReadonlyField('tool-holder-seg-finish', 'Finish', FINISH_LABELS[seg.finish ?? 'steel']);
      }

      fieldsCard.appendChild(form);

      // 4. Segment actions (custom holders only)
      if (isCustom) {
        const draft = this.draft!;
        const addBtn = button('tool-holder-add-segment', '+ Add', 'Insert a new segment directly above this segment', () => {
          if (toolEditingLocked() || !this.draft) return;
          const cur = this.draft.body[this.selectedSegIdx];
          const refDia = cur ? cur.topDiaStr : formatInputNum(32);
          const insertAt = this.selectedSegIdx + 1;
          this.draft.body.splice(insertAt, 0, {
            heightStr: formatInputNum(15),
            bottomDiaStr: refDia,
            topDiaStr: refDia,
            finish: 'steel',
          });
          this.selectedSegIdx = insertAt;
          this.errorMsg = '';
          this.renderInspector(toolEditingLocked());
          this.renderList();
          this.updateLivePreviewAndError();
          this.flushAutoSave();
        });
        addBtn.disabled = locked;

        const rmBtn = button('tool-holder-remove-segment', 'Remove', 'Remove the selected segment', () => {
          if (toolEditingLocked() || !this.draft || this.draft.body.length <= 1) return;
          this.draft.body.splice(this.selectedSegIdx, 1);
          this.selectedSegIdx = Math.min(this.selectedSegIdx, this.draft.body.length - 1);
          this.errorMsg = '';
          this.renderInspector(toolEditingLocked());
          this.renderList();
          this.updateLivePreviewAndError();
          this.flushAutoSave();
        });
        rmBtn.classList.add(segRemoveBtnClass.name);
        rmBtn.disabled = locked || draft.body.length <= 1;

        fieldsCard.appendChild(panel('', segActionsClass, [addBtn, rmBtn]));
      }

      children.push(fieldsCard);
    }

    this.inspectorEl.replaceChildren(...children);
  }

  private updateErrorBanner() {
    this.errorEl.textContent = this.errorMsg;
    this.errorEl.style.display = this.errorMsg ? 'block' : 'none';
  }

  private updateLivePreviewAndError() {
    const {bodyCount, fullSegments} = this.currentBodyInfo();
    const clampedSel = bodyCount > 0 ? Math.max(0, Math.min(this.selectedSegIdx, bodyCount - 1)) : -1;

    if (this.viewer3d) {
      this.viewer3d.setHolder(fullSegments, {
        previewTool: this.previewTool,
        bodyCount,
        selectedSegmentIndex: clampedSel,
        resetCamera: this.pendingCameraReset,
      });
      this.pendingCameraReset = false;
    } else {
      this.previewStage.innerHTML = renderHolderProfileSvg(fullSegments, this.previewTool, clampedSel >= 0 ? clampedSel : undefined);
      this.pendingCameraReset = false;
    }

    this.previewDimEl.textContent = fullSegments.length > 0
        ? `\u00d8${formatCompactDim(holderMaxDiameter(fullSegments))} \u00d7 ${formatCompactDim(holderTotalHeight(fullSegments))}`
        : '';

    this.updateErrorBanner();
  }
}

/** Opens the modal Tool Holder Manager dialog (`#tool-holders-dialog`, [U89]). */
export function openToolHolderDialog(initialHolderId?: string, previewTool?: HolderPreviewTool): void {
  new ToolHolderDialog(initialHolderId, previewTool);
}

// ---- Styles

const dialogBoxClass = cssClass("toolHoldersDialogBox", css`
  width: min(94vw, 880px);
  max-height: calc(100vh - 24px);
`)

const bodyClass = cssClass("toolHoldersBody", css`
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  gap: 10px;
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
  border-right: 1px solid var(--row-sep);
  padding-right: 10px;
`)

const listHeaderClass = cssClass("toolHoldersListHeader", css`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
`)

const listHeaderActionsClass = cssClass("toolHoldersListHeaderActions", css`
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
`)

const newWideClass = cssClass("toolHoldersNewWide", css`
  grid-column: 1 / -1;
`)

const listTitleClass = cssClass("toolHoldersListTitle", css`
  font-weight: 600;
  font-size: var(--text-small);
  text-align: left;
`)

cssClass("toolHoldersListHeader .btn", css`
  height: 2em;
  padding: 0 8px;
  font-size: var(--text-small);
  width: 100%;
  white-space: nowrap;
`)

const listClass = cssClass("toolHoldersList", css`
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  min-height: 0;
  flex: 1;
`)

const sectionLabelClass = cssClass("toolHoldersSectionLabel", css`
  font-size: 0.78em;
  font-weight: 700;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  text-align: left;
  padding: 5px 4px 2px;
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
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
`)

cssClass("toolHoldersDetailHeader .btn", css`
  height: 2em;
  padding: 0 12px;
  font-size: var(--text-small);
  width: auto;
  white-space: nowrap;
  flex-shrink: 0;
`)

const detailTitleClass = cssClass("toolHoldersDetailTitle", css`
  font-size: var(--text-normal);
  font-weight: 600;
  margin-right: auto;
`)

const readonlyBadgeClass = cssClass("toolHoldersReadonlyBadge", css`
  font-size: 0.78em;
  padding: 0.15em 0.55em;
  border-radius: var(--radius-pill);
  background: var(--card-header);
  border: 1px solid var(--card-border);
  color: var(--muted);
`)

const nameInputClass = cssClass("toolHoldersNameInput", css`
  flex: 1;
  min-width: 140px;
  height: 2em;
  padding: 0 8px;
  font-size: var(--text-small);
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
  box-sizing: border-box;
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

const workspaceClass = cssClass("toolHoldersWorkspace", css`
  display: grid;
  grid-template-columns: minmax(220px, 1.1fr) minmax(240px, 1fr);
  gap: 10px;
  flex: 1;
  min-height: 0;
`)

const previewWrapClass = cssClass("toolHoldersPreview", css`
  display: flex;
  flex-direction: column;
  background: var(--viewer-bg);
  border: 1px solid var(--card-border);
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

const previewCaptionClass = cssClass("toolHoldersPreviewCaption", css`
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 5px 10px;
  background: var(--card-header);
  border-top: 1px solid var(--row-sep);
  font-size: 0.82em;
  color: var(--muted);
`)

const previewDimClass = cssClass("toolHoldersPreviewDim", css`
  font-weight: 600;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`)

const inspectorClass = cssClass("toolHoldersInspector", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  padding: 10px;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
`)

const inspectorRowClass = cssClass("toolHoldersInspectorRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--row-sep);
`)

const inspectorLabelClass = cssClass("toolHoldersInspectorLabel", css`
  font-size: 0.82em;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.03em;
  text-align: left;
`)

const cat40ToggleClass = cssClass("toolHoldersCat40Toggle", css`
  min-width: 78px;
  height: 28px;
  padding: 0 12px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--card-border);
  background: var(--menu-bg);
  color: var(--muted);
  font-size: var(--text-small);
  font-weight: 600;
  cursor: pointer;
`)

const cat40ToggleOnClass = cssClass("toolHoldersCat40ToggleOn", css`
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-text);
`)

cssClass("toolHoldersCat40Toggle:disabled", css`
  cursor: default;
  opacity: 0.72;
`)

const segPillsClass = cssClass("toolHoldersSegPills", css`
  gap: 5px;
`)

cssClass("toolHoldersSegPills .segPillBtn", css`
  min-width: 30px;
  height: 28px;
  padding: 0 9px;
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

const segCardClass = cssClass("toolHoldersSegCard", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--row-sep);
`)

const segFormClass = cssClass("toolHoldersSegForm", css`
  display: grid;
  grid-template-columns: auto minmax(90px, 1fr);
  align-items: center;
  gap: 6px 12px;
  font-size: var(--text-small);
`)

const fieldLabelClass = cssClass("toolHoldersFieldLabel", css`
  color: var(--muted);
  text-align: left;
  white-space: nowrap;
`)

const fieldInputClass = cssClass("toolHoldersFieldInput", css`
  width: 100%;
  height: 40px;
  background: var(--menu-bg);
  font-size: inherit;
`)

const fieldSelectClass = cssClass("toolHoldersFieldSelect", css`
  width: 100%;
  height: 40px;
  padding: 0 8px;
  background: var(--menu-bg);
  border: none;
  font-size: inherit;
`)

const fieldReadonlyClass = cssClass("toolHoldersFieldReadonly", css`
  text-align: right;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text);
  padding: 3px 4px;
`)

const segActionsClass = cssClass("toolHoldersSegActions", css`
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 4px;
`)

cssClass("toolHoldersSegActions .btn", css`
  width: auto;
  height: 2em;
  padding: 0 12px;
  font-size: var(--text-small);
  white-space: nowrap;
`)

const segRemoveBtnClass = cssClass("toolHoldersSegRemoveBtn", css`
  margin-left: auto;
`)

const emptyHintClass = cssClass("toolHoldersEmptyHint", css`
  color: var(--muted);
  font-size: 0.85em;
  padding: 6px 4px;
  text-align: left;
`)
