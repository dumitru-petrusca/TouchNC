import {panel} from './ui';
import {button} from './button';
import {css, cssClass} from './commonStyles';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {toolEditingLocked} from './toolAccess';
import {currentToMm, isInchMode, mmToCurrent, mmToDisplay} from '../machine/modal';
import {connectionChannel, modalChannel, statusReportChannel, toolTableChannel} from '../events/eventbus';
import {
  deleteCustomHolder, getCustomHolders, getToolHolder, getToolHolders, saveCustomHolder,
} from '../machine/tools';
import {
  CAT40_FLANGE_SEGMENTS, HOLDER_FINISHES, HolderFinish, holderMaxDiameter, HolderSegment, holderTotalHeight,
  PREDEFINED_HOLDERS, sanitizeHolderSegment, slugifyHolderId, ToolHolder,
} from '../machine/toolHolders';

/**
 * Tool holder manager dialog (`#tool-holders-dialog`, [U89], [R258], [R259]):
 * - Browse predefined standard holders (read-only, cloneable via Duplicate) and custom holders.
 * - Live 2D SVG side-profile preview showing tool + stickout + revolved holder segments shaded by finish.
 * - Create, duplicate, rename, edit segments, delete, and save custom holders in active units (mm/in).
 */

export interface HolderPreviewTool {
  diameterMm?: number;
  fluteLengthMm?: number;
  shankDiameterMm?: number;
  stickoutMm?: number;
}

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
  segments: DraftSegment[];
}

const FINISH_LABELS: Record<HolderFinish, string> = {
  nut: 'Nut (dark)',
  steel: 'Steel',
  dark: 'Dark body',
  knurled: 'Knurled',
};

function unitLabel(): string {
  return isInchMode() ? 'in' : 'mm';
}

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
 * Exported for unit testing.
 */
export function renderHolderProfileSvg(
    segments: readonly HolderSegment[],
    previewTool?: HolderPreviewTool,
): string {
  const W = 280;
  const H = 210;
  const cx = W / 2;
  const padTop = 26;
  const padBottom = 18;
  const padSides = 58;

  if (segments.length == 0) {
    return `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Tool holder profile preview">`
        + `<text x="${cx}" y="${H / 2}" text-anchor="middle" fill="var(--muted, #888)" font-size="12">Enter valid segment dimensions</text></svg>`;
  }

  const cutD = previewTool?.diameterMm && previewTool.diameterMm > 0 ? previewTool.diameterMm : 6.35;
  const shankD = previewTool?.shankDiameterMm && previewTool.shankDiameterMm > 0 ? previewTool.shankDiameterMm : cutD;
  const fluteL = previewTool?.fluteLengthMm && previewTool.fluteLengthMm > 0 ? previewTool.fluteLengthMm : 18;
  const stickout = previewTool?.stickoutMm && previewTool.stickoutMm > 0
      ? previewTool.stickoutMm
      : Math.max(fluteL + 7, 25);
  const clampedFlute = Math.min(fluteL, stickout);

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
  // Tool flutes (from top of flutes down to tool tip)
  if (yTip > yFluteTop + 0.5) {
    const flH = yTip - yFluteTop;
    parts.push(
        `<rect x="${(cx - cutHalfW).toFixed(2)}" y="${yFluteTop.toFixed(2)}" `
        + `width="${(cutHalfW * 2).toFixed(2)}" height="${flH.toFixed(2)}" `
        + `fill="url(#th-grad-flute)" stroke="#3d5a80" stroke-width="0.9"/>`,
    );
    // Subtle diagonal helical flute lines
    const step = Math.max(5, Math.min(10, cutHalfW * 1.4));
    for (let fy = yFluteTop + step * 0.6; fy < yTip - 1.5; fy += step) {
      const fy2 = Math.min(yTip - 0.5, fy + step * 0.55);
      parts.push(
          `<line x1="${(cx - cutHalfW + 0.8).toFixed(2)}" y1="${fy.toFixed(2)}" `
          + `x2="${(cx + cutHalfW - 0.8).toFixed(2)}" y2="${fy2.toFixed(2)}" `
          + `stroke="#3d5a80" stroke-width="0.7" stroke-opacity="0.55"/>`,
      );
    }
  }

  // Holder segments (ordered bottom-up from yNose upward to yTop)
  let zAccum = 0;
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
    parts.push(
        `<polygon data-segment="${i}" data-finish="${s.finish ?? 'steel'}" points="${pts}" `
        + `fill="${finishFill(s.finish)}" stroke="${finishStroke(s.finish)}" stroke-width="1"/>`,
    );
    if (s.finish == 'knurled') {
      parts.push(`<polygon points="${pts}" fill="url(#th-pattern-knurl)" opacity="0.45"/>`);
    } else if (s.finish == 'nut') {
      const segH = yBot - ySegTop;
      if (segH >= 8) {
        const slotY = ySegTop + segH * 0.35;
        const slotH = Math.max(2.5, segH * 0.25);
        const slotW = Math.max(2, Math.min(rBot, rTop) * 0.22);
        parts.push(
            `<rect x="${(cx - rBot + 2).toFixed(2)}" y="${slotY.toFixed(2)}" width="${slotW.toFixed(2)}" height="${slotH.toFixed(2)}" fill="#11161c" rx="1"/>`,
            `<rect x="${(cx + rBot - 2 - slotW).toFixed(2)}" y="${slotY.toFixed(2)}" width="${slotW.toFixed(2)}" height="${slotH.toFixed(2)}" fill="#11161c" rx="1"/>`,
        );
      }
    }
    zAccum += s.heightMm;
  }

  // Centerline
  parts.push(
      `<line x1="${cx}" y1="${(yTop - 6).toFixed(2)}" x2="${cx}" y2="${(yTip + 6).toFixed(2)}" `
      + `stroke="#8899aa" stroke-width="0.7" stroke-dasharray="4 3" opacity="0.65"/>`,
  );

  // Dimension annotations: max Ø (top), holder height (right), stickout (left)
  const maxHalfW = (holderMaxDiameter(segments) / 2) * scale;
  const dimTopY = Math.max(12, yTop - 8);
  const dimRightX = Math.min(W - 44, cx + maxHalfW + 12);
  const dimLeftX = Math.max(44, cx - Math.max(maxHalfW, shankHalfW) - 12);

  parts.push(
      // Max diameter callout (top)
      `<line x1="${(cx - maxHalfW).toFixed(2)}" y1="${dimTopY.toFixed(2)}" x2="${(cx + maxHalfW).toFixed(2)}" y2="${dimTopY.toFixed(2)}" stroke="#5c9ce6" stroke-width="0.9"/>`,
      `<text x="${cx}" y="${(dimTopY - 3).toFixed(2)}" text-anchor="middle" fill="var(--text, #ddd)" font-size="10.5" font-weight="600">\u00d8${escapeXml(formatCompactDim(holderMaxDiameter(segments)))}</text>`,
      // Holder total height callout (right)
      `<line x1="${dimRightX.toFixed(2)}" y1="${yTop.toFixed(2)}" x2="${dimRightX.toFixed(2)}" y2="${yNose.toFixed(2)}" stroke="#5c9ce6" stroke-width="0.9"/>`,
      `<line x1="${(dimRightX - 3).toFixed(2)}" y1="${yTop.toFixed(2)}" x2="${(dimRightX + 3).toFixed(2)}" y2="${yTop.toFixed(2)}" stroke="#5c9ce6" stroke-width="0.9"/>`,
      `<line x1="${(dimRightX - 3).toFixed(2)}" y1="${yNose.toFixed(2)}" x2="${(dimRightX + 3).toFixed(2)}" y2="${yNose.toFixed(2)}" stroke="#5c9ce6" stroke-width="0.9"/>`,
      `<text x="${(dimRightX + 5).toFixed(2)}" y="${((yTop + yNose) / 2 + 3.5).toFixed(2)}" text-anchor="start" fill="var(--text, #ddd)" font-size="10">${escapeXml(formatCompactDim(holderH))}</text>`,
      // Stickout callout (left)
      `<line x1="${dimLeftX.toFixed(2)}" y1="${yNose.toFixed(2)}" x2="${dimLeftX.toFixed(2)}" y2="${yTip.toFixed(2)}" stroke="#e59a38" stroke-width="0.9"/>`,
      `<line x1="${(dimLeftX - 3).toFixed(2)}" y1="${yNose.toFixed(2)}" x2="${(dimLeftX + 3).toFixed(2)}" y2="${yNose.toFixed(2)}" stroke="#e59a38" stroke-width="0.9"/>`,
      `<line x1="${(dimLeftX - 3).toFixed(2)}" y1="${yTip.toFixed(2)}" x2="${(dimLeftX + 3).toFixed(2)}" y2="${yTip.toFixed(2)}" stroke="#e59a38" stroke-width="0.9"/>`,
      `<text x="${(dimLeftX - 5).toFixed(2)}" y="${((yNose + yTip) / 2 + 3.5).toFixed(2)}" text-anchor="end" fill="#e59a38" font-size="10">SO ${escapeXml(formatCompactDim(stickout))}</text>`,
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
  private readonly previewTool?: HolderPreviewTool;
  private selectedId: string;
  private draft: HolderDraft | null = null;
  private errorMsg = '';

  constructor(initialHolderId?: string, previewTool?: HolderPreviewTool) {
    this.previewTool = previewTool;
    const all = getToolHolders();
    this.selectedId = (initialHolderId && all.some(h => h.id == initialHolderId))
        ? initialHolderId
        : (PREDEFINED_HOLDERS.find(h => h.id == 'er16')?.id ?? PREDEFINED_HOLDERS[0].id);
    this.loadDraftForSelection();

    const newBtn = button('tool-holder-new', '+ New', 'Create a new custom holder', () => this.createNew());
    const listWrap = panel('tool-holders-list-pane', listPaneClass, [
      panel('', listHeaderClass, [panel('', listTitleClass, 'Library'), newBtn]),
      this.listPane,
    ]);
    const body = panel('tool-holders-body', bodyClass, [listWrap, this.detailPane]);

    const onUpdate = () => this.render();
    const onModal = (e: { unitsChanged(): boolean }) => {
      if (e.unitsChanged()) {
        if (this.draft && !this.draft.isNew) {
          this.loadDraftForSelection();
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
        connectionChannel.unregister(onUpdate);
        toolTableChannel.unregister(onUpdate);
        modalChannel.unregister(onModal);
        statusReportChannel.unregister(onStatus);
      },
    });
    this.render();
  }

  private loadDraftForSelection() {
    this.errorMsg = '';
    const h = getToolHolder(this.selectedId);
    if (h && !h.predefined) {
      this.draft = {
        id: h.id,
        name: h.name,
        style: h.style ?? 'custom',
        isNew: false,
        segments: h.segments.map(toDraftSegment),
      };
    } else {
      this.draft = null;
    }
  }

  private selectHolder(id: string) {
    this.selectedId = id;
    this.loadDraftForSelection();
    this.render();
  }

  private createNew() {
    if (toolEditingLocked()) return;
    const existingIds = getToolHolders().map(h => h.id);
    const customNames = new Set(getCustomHolders().map(h => h.name));
    let name = 'Custom holder';
    for (let i = 2; customNames.has(name); i++) name = `Custom holder ${i}`;
    const id = slugifyHolderId(name, existingIds);
    this.selectedId = id;
    this.errorMsg = '';
    this.draft = {
      id,
      name,
      style: 'custom',
      isNew: true,
      segments: [
        toDraftSegment({heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'}),
        toDraftSegment({heightMm: 25, bottomDiameterMm: 38, topDiameterMm: 44.45, finish: 'dark'}),
        ...CAT40_FLANGE_SEGMENTS.map(toDraftSegment),
      ],
    };
    this.render();
  }

  private duplicateSelected() {
    if (toolEditingLocked()) return;
    let sourceName = 'Custom holder';
    let sourceStyle: ToolHolder['style'] = 'custom';
    let sourceSegs: HolderSegment[] = [];
    if (this.draft) {
      sourceName = this.draft.name.trim() || 'Custom holder';
      sourceStyle = this.draft.style ?? 'custom';
      const parsed = parseDraftSegments(this.draft.segments);
      sourceSegs = parsed.segments.length > 0
          ? parsed.segments
          : [{heightMm: 20, bottomDiameterMm: 25, topDiameterMm: 25, finish: 'steel'}];
    } else {
      const h = getToolHolder(this.selectedId);
      if (!h) return;
      sourceName = h.name;
      sourceStyle = h.style ?? 'custom';
      sourceSegs = h.segments;
    }
    const existingIds = getToolHolders().map(h => h.id);
    const copyName = `${sourceName} copy`;
    const id = slugifyHolderId(copyName, existingIds);
    this.selectedId = id;
    this.errorMsg = '';
    this.draft = {
      id,
      name: copyName,
      style: sourceStyle,
      isNew: true,
      segments: sourceSegs.map(toDraftSegment),
    };
    this.render();
  }

  private async saveDraft() {
    if (toolEditingLocked() || !this.draft) return;
    const name = this.draft.name.trim();
    if (!name) {
      this.errorMsg = 'Enter a holder name.';
      this.updateLivePreviewAndError();
      return;
    }
    const parsed = parseDraftSegments(this.draft.segments);
    if (parsed.error) {
      this.errorMsg = parsed.error;
      this.updateLivePreviewAndError();
      return;
    }
    const res = await saveCustomHolder({
      id: this.draft.id,
      name,
      style: this.draft.style ?? 'custom',
      segments: parsed.segments,
    });
    if (!res.ok) {
      this.errorMsg = res.error;
      this.updateLivePreviewAndError();
      return;
    }
    this.errorMsg = '';
    this.draft.isNew = false;
    this.draft.name = res.holder.name;
    this.selectedId = res.holder.id;
    this.render();
  }

  private async deleteDraft() {
    if (toolEditingLocked() || !this.draft) return;
    const id = this.draft.id;
    const wasNew = this.draft.isNew;
    this.draft = null;
    this.errorMsg = '';
    if (!wasNew) {
      await deleteCustomHolder(id);
    }
    const remaining = getCustomHolders();
    this.selectedId = remaining[0]?.id ?? PREDEFINED_HOLDERS[0].id;
    this.loadDraftForSelection();
    this.render();
  }

  private render() {
    const locked = toolEditingLocked();
    const newBtn = document.getElementById('tool-holder-new') as HTMLButtonElement | null;
    if (newBtn) newBtn.disabled = locked;
    this.renderList();
    this.renderDetail(locked);
  }

  private renderList() {
    const items: HTMLElement[] = [];
    const custom = getCustomHolders();

    items.push(panel('', sectionLabelClass, 'Predefined'));
    for (const h of PREDEFINED_HOLDERS) {
      items.push(this.listRow(h.id, h.name, `${formatCompactDim(holderMaxDiameter(h.segments))} \u00d7 ${formatCompactDim(holderTotalHeight(h.segments))}`));
    }

    items.push(panel('', sectionLabelClass, 'Custom'));
    if (this.draft && this.draft.isNew) {
      const parsed = parseDraftSegments(this.draft.segments);
      const meta = parsed.segments.length > 0
          ? `${formatCompactDim(holderMaxDiameter(parsed.segments))} \u00d7 ${formatCompactDim(holderTotalHeight(parsed.segments))} (unsaved)`
          : 'unsaved';
      items.push(this.listRow(this.draft.id, this.draft.name.trim() || 'Untitled holder', meta));
    }
    if (custom.length == 0 && !(this.draft && this.draft.isNew)) {
      items.push(panel('', emptyHintClass, 'No custom holders yet'));
    } else {
      for (const h of custom) {
        items.push(this.listRow(h.id, h.name, `${formatCompactDim(holderMaxDiameter(h.segments))} \u00d7 ${formatCompactDim(holderTotalHeight(h.segments))}`));
      }
    }
    const scrollTop = this.listPane.scrollTop;
    this.listPane.replaceChildren(...items);
    this.listPane.scrollTop = scrollTop;
  }

  private listRow(id: string, name: string, meta: string): HTMLElement {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = listRowClass.name;
    row.dataset.holderId = id;
    if (id == this.selectedId) row.classList.add(listRowSelectedClass.name);
    const nameEl = document.createElement('span');
    nameEl.className = listRowNameClass.name;
    nameEl.textContent = name;
    const metaEl = document.createElement('span');
    metaEl.className = listRowMetaClass.name;
    metaEl.textContent = meta;
    row.append(nameEl, metaEl);
    row.onclick = () => this.selectHolder(id);
    return row;
  }

  private renderDetail(locked: boolean) {
    const children: HTMLElement[] = [];

    if (this.draft) {
      const draft = this.draft;
      const nameInput = document.createElement('input');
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
        this.updateLivePreviewAndError();
      };

      const dupBtn = button('tool-holder-duplicate', 'Duplicate', 'Duplicate this holder', () => this.duplicateSelected());
      dupBtn.disabled = locked;
      const delBtn = button('tool-holder-delete', 'Delete', 'Delete this custom holder', () => { void this.deleteDraft(); });
      delBtn.classList.add(dangerBtnClass.name);
      delBtn.disabled = locked;
      const saveBtn = button('tool-holder-save', 'Save', 'Save custom holder to tools.json', () => { void this.saveDraft(); });
      saveBtn.classList.add(primaryBtnClass.name);
      saveBtn.disabled = locked;

      children.push(panel('', detailHeaderClass, [nameInput, dupBtn, delBtn, saveBtn]));
    } else {
      const h = getToolHolder(this.selectedId);
      if (!h) {
        this.detailPane.replaceChildren(panel('', emptyHintClass, 'Select a holder'));
        return;
      }
      const titleEl = panel('', detailTitleClass, h.name);
      const badge = panel('', readonlyBadgeClass, 'Predefined');
      const dupBtn = button('tool-holder-duplicate', 'Duplicate', 'Create an editable custom copy', () => this.duplicateSelected());
      dupBtn.classList.add(primaryBtnClass.name);
      dupBtn.disabled = locked;
      children.push(panel('', detailHeaderClass, [titleEl, badge, dupBtn]));
    }

    // Live 2D SVG preview container
    const previewWrap = panel('tool-holder-preview', previewWrapClass);
    children.push(previewWrap);

    // Error banner (hidden when empty)
    const errEl = panel('tool-holder-error', errorClass);
    children.push(errEl);

    // Segment table
    const unit = unitLabel();
    const tableWrap = panel('', segSectionClass, [
      panel('', segCaptionClass, `Segments bottom-up from holder nose (${unit})`),
      this.buildSegmentTable(locked),
    ]);
    if (this.draft) {
      const addSegBtn = button('tool-holder-add-segment', '+ Add segment', 'Append segment on top', () => {
        if (toolEditingLocked() || !this.draft) return;
        const last = this.draft.segments[this.draft.segments.length - 1];
        const refDia = last ? last.topDiaStr : formatInputNum(32);
        this.draft.segments.push({
          heightStr: formatInputNum(15),
          bottomDiaStr: refDia,
          topDiaStr: refDia,
          finish: 'steel',
        });
        this.renderDetail(toolEditingLocked());
      });
      addSegBtn.disabled = locked;
      tableWrap.appendChild(panel('', addSegWrapClass, [addSegBtn]));
    }
    children.push(tableWrap);

    this.detailPane.replaceChildren(...children);
    this.updateLivePreviewAndError();
  }

  private buildSegmentTable(locked: boolean): HTMLElement {
    const unit = unitLabel();
    const table = document.createElement('table');
    table.id = 'tool-holder-segments';
    table.className = segTableClass.name;

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const h of ['#', `Height (${unit})`, `Bottom \u00d8`, `Top \u00d8`, 'Finish', ...(this.draft ? [''] : [])]) {
      const th = document.createElement('th');
      th.textContent = h;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    if (this.draft) {
      const draft = this.draft;
      draft.segments.forEach((seg, idx) => {
        const tr = document.createElement('tr');
        const tdIdx = document.createElement('td');
        tdIdx.textContent = String(idx + 1);
        tr.appendChild(tdIdx);

        const makeNumCell = (val: string, field: 'heightStr' | 'bottomDiaStr' | 'topDiaStr', aria: string) => {
          const td = document.createElement('td');
          const inp = document.createElement('input');
          inp.type = 'number';
          inp.step = 'any';
          inp.min = '0.01';
          inp.className = segInputClass.name;
          inp.value = val;
          inp.setAttribute('aria-label', `${aria} segment ${idx + 1}`);
          inp.dataset.segIndex = String(idx);
          inp.dataset.segField = field;
          inp.disabled = locked;
          inp.oninput = () => {
            seg[field] = inp.value;
            this.errorMsg = '';
            this.updateLivePreviewAndError();
          };
          td.appendChild(inp);
          return td;
        };

        tr.appendChild(makeNumCell(seg.heightStr, 'heightStr', 'Height'));
        tr.appendChild(makeNumCell(seg.bottomDiaStr, 'bottomDiaStr', 'Bottom diameter'));
        tr.appendChild(makeNumCell(seg.topDiaStr, 'topDiaStr', 'Top diameter'));

        const tdFin = document.createElement('td');
        const sel = document.createElement('select');
        sel.className = segSelectClass.name;
        sel.setAttribute('aria-label', `Finish segment ${idx + 1}`);
        sel.dataset.segIndex = String(idx);
        sel.disabled = locked;
        for (const f of HOLDER_FINISHES) {
          const o = document.createElement('option');
          o.value = f;
          o.textContent = FINISH_LABELS[f];
          sel.appendChild(o);
        }
        sel.value = seg.finish;
        sel.onchange = () => {
          seg.finish = sel.value as HolderFinish;
          this.updateLivePreviewAndError();
        };
        tdFin.appendChild(sel);
        tr.appendChild(tdFin);

        const tdDel = document.createElement('td');
        const rm = button('', '\u00d7', 'Remove segment', () => {
          if (toolEditingLocked() || draft.segments.length <= 1) return;
          draft.segments.splice(idx, 1);
          this.renderDetail(toolEditingLocked());
        });
        rm.classList.add(segRemoveClass.name);
        rm.disabled = locked || draft.segments.length <= 1;
        tdDel.appendChild(rm);
        tr.appendChild(tdDel);

        tbody.appendChild(tr);
      });
    } else {
      const h = getToolHolder(this.selectedId);
      const segs = h?.segments ?? [];
      segs.forEach((seg, idx) => {
        const tr = document.createElement('tr');
        const cells = [
          String(idx + 1),
          formatInputNum(seg.heightMm),
          formatInputNum(seg.bottomDiameterMm),
          formatInputNum(seg.topDiameterMm),
          FINISH_LABELS[seg.finish ?? 'steel'],
        ];
        for (const text of cells) {
          const td = document.createElement('td');
          td.textContent = text;
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      });
    }

    table.appendChild(tbody);
    return table;
  }

  private updateLivePreviewAndError() {
    const previewWrap = this.detailPane.querySelector('#tool-holder-preview');
    const errEl = this.detailPane.querySelector('#tool-holder-error') as HTMLElement | null;
    let segments: HolderSegment[] = [];
    if (this.draft) {
      const parsed = parseDraftSegments(this.draft.segments);
      segments = parsed.segments;
    } else {
      segments = getToolHolder(this.selectedId)?.segments ?? [];
    }
    if (previewWrap) {
      previewWrap.innerHTML = renderHolderProfileSvg(segments, this.previewTool);
    }
    if (errEl) {
      errEl.textContent = this.errorMsg;
      errEl.style.display = this.errorMsg ? 'block' : 'none';
    }
  }
}

/** Opens the modal Tool Holder Manager dialog (`#tool-holders-dialog`, [U89]). */
export function openToolHolderDialog(initialHolderId?: string, previewTool?: HolderPreviewTool): void {
  new ToolHolderDialog(initialHolderId, previewTool);
}

// ---- Styles

const dialogBoxClass = cssClass("toolHoldersDialogBox", css`
  width: min(94vw, 840px);
`)

const bodyClass = cssClass("toolHoldersBody", css`
  display: grid;
  grid-template-columns: 230px minmax(0, 1fr);
  gap: 12px;
  min-height: 380px;
  max-height: 68vh;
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
  align-items: center;
  justify-content: space-between;
  gap: 6px;
`)

const listTitleClass = cssClass("toolHoldersListTitle", css`
  font-weight: 600;
  font-size: var(--text-small);
`)

cssClass("toolHoldersListHeader .btn", css`
  height: 1.8em;
  padding: 0 0.65em;
  font-size: var(--text-small);
  width: auto;
`)

const listClass = cssClass("toolHoldersList", css`
  display: flex;
  flex-direction: column;
  gap: 3px;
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
  padding: 6px 4px 2px;
`)

const listRowClass = cssClass("toolHoldersListRow", css`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  width: 100%;
  padding: 5px 8px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: var(--menu-bg);
  color: var(--text);
  font-size: var(--text-small);
  cursor: pointer;
  text-align: left;
  box-sizing: border-box;
`)

const listRowSelectedClass = cssClass("toolHoldersListRowSelected", css`
  border-color: #2f74d0;
  background: var(--btn-on-bg);
`)

const listRowNameClass = cssClass("toolHoldersListRowName", css`
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
`)

const listRowMetaClass = cssClass("toolHoldersListRowMeta", css`
  font-size: 0.8em;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
`)

const detailClass = cssClass("toolHoldersDetail", css`
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
`)

const detailHeaderClass = cssClass("toolHoldersDetailHeader", css`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
`)

cssClass("toolHoldersDetailHeader .btn", css`
  height: 2em;
  padding: 0 0.75em;
  font-size: var(--text-small);
  width: auto;
`)

const detailTitleClass = cssClass("toolHoldersDetailTitle", css`
  font-size: var(--text-normal);
  font-weight: 600;
  margin-right: auto;
`)

const readonlyBadgeClass = cssClass("toolHoldersReadonlyBadge", css`
  font-size: 0.78em;
  padding: 0.15em 0.55em;
  border-radius: 0.8em;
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
  border-radius: 4px;
  box-sizing: border-box;
`)

const primaryBtnClass = cssClass("toolHoldersPrimaryBtn", css`
  background-color: #2f74d0;
  color: white;
  font-weight: 600;
`)

const dangerBtnClass = cssClass("toolHoldersDangerBtn", css`
  background-color: #c93737;
  color: white;
`)

const previewWrapClass = cssClass("toolHoldersPreview", css`
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 5px;
  padding: 4px;
  min-height: 214px;
`)

const errorClass = cssClass("toolHoldersError", css`
  display: none;
  padding: 6px 10px;
  border-radius: 4px;
  background: rgba(201, 55, 55, 0.16);
  border: 1px solid #c93737;
  color: #e05a5a;
  font-size: 0.9em;
  text-align: left;
`)

const segSectionClass = cssClass("toolHoldersSegSection", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
`)

const segCaptionClass = cssClass("toolHoldersSegCaption", css`
  font-size: 0.82em;
  color: var(--muted);
  text-align: left;
`)

const segTableClass = cssClass("toolHoldersSegTable", css`
  width: 100%;
  border-collapse: collapse;
  font-size: 0.9em;
  font-variant-numeric: tabular-nums;
`)

cssClass("toolHoldersSegTable th, .toolHoldersSegTable td", css`
  padding: 4px 5px;
  border-bottom: 1px solid var(--row-sep);
  text-align: left;
`)

cssClass("toolHoldersSegTable th", css`
  font-size: 0.85em;
  color: var(--muted);
  font-weight: 600;
`)

const segInputClass = cssClass("toolHoldersSegInput", css`
  width: 68px;
  height: 1.85em;
  padding: 0 5px;
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  font-size: inherit;
  box-sizing: border-box;
`)

const segSelectClass = cssClass("toolHoldersSegSelect", css`
  height: 1.85em;
  padding: 0 4px;
  background: var(--card-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  font-size: inherit;
`)

const segRemoveClass = cssClass("toolHoldersSegRemove", css`
  width: 1.8em;
  height: 1.8em;
  padding: 0;
  font-size: inherit;
`)

const addSegWrapClass = cssClass("toolHoldersAddSegWrap", css`
  display: flex;
  justify-content: flex-start;
`)

cssClass("toolHoldersAddSegWrap .btn", css`
  width: auto;
  height: 1.85em;
  padding: 0 0.7em;
  font-size: 0.9em;
`)

const emptyHintClass = cssClass("toolHoldersEmptyHint", css`
  color: var(--muted);
  font-size: 0.85em;
  padding: 6px 4px;
  text-align: left;
`)
