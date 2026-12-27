import {panel, trackInputFocus} from './ui';
import {button, labelledButton} from './button';
import {Icon, svgIcon} from './icons';
import {beep} from './feedback';
import {btnDangerClass, css, cssClass, globalCss} from './commonStyles';
import {numFieldButton, numFieldInlineValueClass, selectField, selectInlineClass, selectRow} from './controls';
import {settingsInputClass, settingsInputRowClass, settingsLabelClass} from '../config/settingsStyles';
import {NumpadType} from './numpad';
import {DialogShell, dialogButton} from '../dialog/dialogShell';
import {ConfirmDialog} from '../dialog/confirmdlg';
import {currentToMm, isInchMode, mmToCurrent} from '../machine/modal';
import {currentState} from '../machine/machine';
import {isOffline} from '../http/connection';
import {connectionChannel, fixtureLibraryChannel, modalChannel, statusReportChannel} from '../events/eventbus';
import {messages} from '../messages/messages';
import {dropbox} from '../fs/dropboxdialog';
import {DropboxError} from '../fs/dropbox';
import {exportFixturesToDropbox, fetchFixturesFromDropbox} from '../fs/fixtureDropbox';
import {deleteFixture, getFixture, getFixtures, importFixtures, saveFixture} from '../cam/fixtureLibrary';
import {
  ChuckFixtureParams, chuckSizeError, ChuckSizeField, DEFAULT_FIXTURES, Fixture, FixtureJawSteps, slugifyFixtureId,
  uniqueFixtureName, ViseFixtureParams, viseSizeError, ViseSizeField, VISE_SIZE_FIELDS,
} from '../cam/fixtures';
import {FixtureViewer3D} from './fixtureViewer3d';

/**
 * Fixtures dialog (`#fixtures-dialog`, [U97], [R309]): the workholding fixture library ([R308]) in
 * the tool holder dialog's layout — a sorted list under icon-only actions, a 3D preview of the
 * selected fixture clamping a sample stock, and Settings-style rows for its name, type and sizes in
 * active units. Edits save at once; Dropbox export/import ([R310]–[R312]); locked while
 * {ProgramLocked}.
 */

const PROGRAM_LOCKED = ['Run', 'Hold', 'Door0', 'Door1'];

/** Fixture editing is locked while a program runs or is held on a connected controller ([R309]). */
export function fixtureEditingLocked(): boolean {
  return !isOffline() && PROGRAM_LOCKED.includes(currentState.name);
}

const VISE_LABELS: Record<ViseSizeField, string> = {
  jawWidthMm: 'Jaw width',
  jawHeightMm: 'Jaw height',
  jawThicknessMm: 'Jaw thickness',
  maxOpeningMm: 'Max opening',
  bodyLengthMm: 'Body length',
  bodyWidthMm: 'Body width',
  bodyHeightMm: 'Body height',
  baseWidthMm: 'Flange width',
  baseHeightMm: 'Flange height',
};
const VISE_TITLES: Record<ViseSizeField, string> = {
  jawWidthMm: 'Jaw plate width along the clamped faces',
  jawHeightMm: 'Jaw plate height above the vise body',
  jawThicknessMm: 'Jaw plate thickness',
  maxOpeningMm: 'Largest clamped span',
  bodyLengthMm: 'Body length at the maximum opening',
  bodyWidthMm: 'Body width across the jaws',
  bodyHeightMm: 'Height from the table to the jaw top',
  baseWidthMm: 'Base flange width',
  baseHeightMm: 'Base flange height',
};
const CHUCK_FIELDS: Array<{ field: ChuckSizeField, label: string, title: string, auto?: boolean }> = [
  {field: 'bodyDiameterMm', label: 'Body \u00d8', title: 'Chuck body diameter'},
  {field: 'bodyHeightMm', label: 'Body height', title: 'Chuck body height below its face'},
  {field: 'jawWidthMm', label: 'Jaw width', title: 'Tangential width of each jaw'},
  {field: 'jawHeightMm', label: 'Jaw height', title: 'Jaw height above the chuck face (empty or 0 = Auto: the grip height)', auto: true},
  {field: 'jawDepthMm', label: 'Jaw depth', title: 'Radial jaw depth from the grip circle (empty or 0 = Auto: to the body edge)', auto: true},
];

const EXPORT_TITLE = 'Export fixtures to Dropbox';
const IMPORT_TITLE = 'Import fixtures from Dropbox';
const CONNECT_DROPBOX_TITLE = 'Connect Dropbox in Preferences';
const fixtureCount = (n: number) => `${n} fixture${n == 1 ? '' : 's'}`;

function formatInputNum(mm: number): string {
  return Number(mmToCurrent(mm).toFixed(isInchMode() ? 4 : 3)).toString();
}

/** A length for [M79]: `44.45 mm` or `1.75 in`. */
function formatLimit(mm: number): string {
  return isInchMode() ? `${Number((mm / 25.4).toFixed(4))} in` : `${Number(mm.toFixed(2))} mm`;
}

const roundMm = (mm: number) => Math.round(mm * 10000) / 10000;

/** Icon-only `New vise` / `New chuck` glyphs: the kind's outline with a plus (none for the top-bar glyph). */
function kindIcon(kind: 'vise' | 'chuck', plus = true): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', plus ? '0 0 32 24' : '0 0 24 24');
  svg.setAttribute('width', plus ? '2em' : '1.5em');
  svg.setAttribute('height', '1.5em');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.innerHTML = (kind == 'vise'
    ? '<rect x="2" y="17" width="20" height="4" rx="1"/><rect x="3" y="7" width="5" height="10" rx="0.8"/><rect x="16" y="7" width="5" height="10" rx="0.8"/><rect x="8.5" y="10" width="7" height="7" rx="0.5" stroke-dasharray="2 1.5"/>'
    : '<circle cx="11" cy="12" r="9"/><circle cx="11" cy="12" r="2.6"/><rect x="9.6" y="3.6" width="2.8" height="5" rx="0.6"/><rect x="9.6" y="3.6" width="2.8" height="5" rx="0.6" transform="rotate(120 11 12)"/><rect x="9.6" y="3.6" width="2.8" height="5" rx="0.6" transform="rotate(-120 11 12)"/>')
    + (plus ? '<path d="M27 4v8M23 8h8" stroke-width="2"/>' : '');
  return svg;
}

class FixturesDialog {
  private readonly shell: DialogShell;
  private readonly listPane = panel('fixtures-list', listClass);
  private readonly errorEl = panel('fixture-error', errorClass);
  private readonly noticeEl = panel('fixture-notice', noticeClass);
  private readonly previewStage = panel('fixture-preview', previewStageClass);
  private readonly sideEl = panel('fixture-side', sideClass);
  private readonly newViseBtn: HTMLButtonElement;
  private readonly newChuckBtn: HTMLButtonElement;
  private readonly dupBtn: HTMLButtonElement;
  private readonly delBtn: HTMLButtonElement;
  private readonly exportBtn: HTMLButtonElement;
  private readonly importBtn: HTMLButtonElement;
  private viewer: FixtureViewer3D | null = null;
  private selectedId = '';
  /** The selected fixture as edited (the name may be ahead of the library while typing). */
  private draft: Fixture | null = null;
  private errorMsg = '';
  private noticeMsg = '';
  private dropboxBusy: 'export' | 'import' | null = null;
  private closed = false;
  private nameTimer: ReturnType<typeof setTimeout> | null = null;
  private savingOwn = false;
  private pendingCameraReset = true;

  constructor(initialId?: string) {
    const all = getFixtures();
    this.selectedId = initialId && all.some(f => f.id == initialId) ? initialId : all[0]?.id ?? '';
    this.loadDraft();

    const icon = (i: Icon) => svgIcon(i, '1.5em', '1.5em');
    this.newViseBtn = button('fixture-new-vise', kindIcon('vise'), 'New vise', () => void this.createNew('vise'), '', iconBtnClass);
    this.newChuckBtn = button('fixture-new-chuck', kindIcon('chuck'), 'New chuck', () => void this.createNew('chuck'), '', iconBtnClass);
    this.dupBtn = button('fixture-duplicate', icon(Icon.copy), 'Duplicate this fixture', () => void this.duplicate(), '', iconBtnClass);
    this.delBtn = button('fixture-delete', icon(Icon.trash), 'Delete this fixture', () => void this.deleteSelected(), '', iconBtnClass);
    this.delBtn.classList.add(btnDangerClass.name);
    this.exportBtn = button('fixtures-export', icon(Icon.upload), EXPORT_TITLE, () => this.confirmExport(), '', iconBtnClass);
    this.importBtn = button('fixtures-import', icon(Icon.download), IMPORT_TITLE, () => void this.importFromDropbox(), '', iconBtnClass);
    const actions = panel('fixtures-actions', listActionsClass, [
      panel('', listActionsRowClass, [this.newViseBtn, this.newChuckBtn]),
      panel('', listActionsRowClass, [this.dupBtn, this.delBtn, this.exportBtn, this.importBtn]),
    ]);
    const listWrap = panel('fixtures-list-pane', listPaneClass, [actions, this.listPane]);
    const previewWrap = panel('', previewWrapClass, [this.previewStage]);
    const workspace = panel('', workspaceClass, [previewWrap, this.sideEl]);
    const detail = panel('fixture-detail', detailClass, [this.errorEl, this.noticeEl, workspace]);
    const body = panel('fixtures-body', bodyClass, [listWrap, detail]);

    const onLibrary = () => {
      if (this.savingOwn) return;
      if (!getFixture(this.selectedId) && this.draft) {
        this.selectedId = getFixtures()[0]?.id ?? '';
      }
      this.loadDraft();
      this.render();
    };
    const onLock = () => this.render();
    const onModal = (e: { unitsChanged(): boolean }) => { if (e.unitsChanged()) this.render(); };
    const onStatus = (e: { nameChanged(): boolean }) => { if (e.nameChanged()) this.render(); };
    fixtureLibraryChannel.register(onLibrary, 'fixtures-dialog');
    connectionChannel.register(onLock, 'fixtures-dialog');
    modalChannel.register(onModal, 'fixtures-dialog');
    statusReportChannel.register(onStatus, 'fixtures-dialog');

    this.shell = new DialogShell({
      id: 'fixtures-dialog',
      title: 'Fixtures',
      size: 'large',
      contentCss: dialogBoxClass,
      body,
      actions: [dialogButton('fixtures-close', 'Close', () => this.shell.close())],
      onClosed: () => {
        this.closed = true;
        this.flushName();
        if (activeDialog === this) activeDialog = null;
        fixtureLibraryChannel.unregister(onLibrary);
        connectionChannel.unregister(onLock);
        modalChannel.unregister(onModal);
        statusReportChannel.unregister(onStatus);
        this.viewer?.dispose();
        this.viewer = null;
      },
    });
    activeDialog = this;
    try {
      this.viewer = new FixtureViewer3D(this.previewStage);
    } catch {
      this.viewer = null;
      this.previewStage.append(panel('', emptyHintClass, '3D preview unavailable'));
    }
    this.render();
  }

  select(id: string) {
    if (!getFixture(id)) return;
    this.flushName();
    this.selectedId = id;
    this.pendingCameraReset = true;
    this.loadDraft();
    this.render();
  }

  private loadDraft() {
    const f = getFixture(this.selectedId);
    // keep a name being typed for the same fixture
    const typing = this.nameTimer !== null && this.draft?.id == f?.id ? this.draft!.name : undefined;
    this.draft = f ? {...f, ...(typing != undefined ? {name: typing} : {})} : null;
  }

  // ---- Library edits ([R308], [R309])

  private async persist(next: Fixture): Promise<boolean> {
    this.savingOwn = true;
    try {
      return await saveFixture(next);
    } finally {
      this.savingOwn = false;
    }
  }

  private async createNew(kind: 'vise' | 'chuck') {
    if (fixtureEditingLocked()) return;
    this.flushName();
    const all = getFixtures();
    const template = DEFAULT_FIXTURES.find(f => f.id == (kind == 'vise' ? 'kurt-4' : '3-jaw-100mm'))!;
    const name = uniqueFixtureName(kind == 'vise' ? 'Custom vise' : 'Custom chuck', all.map(f => f.name));
    await this.addFixture({...template, name, id: slugifyFixtureId(name, all.map(f => f.id))});
  }

  private async duplicate() {
    if (fixtureEditingLocked() || !this.draft) return;
    this.flushName();
    const all = getFixtures();
    const name = uniqueFixtureName(`${this.draft.name.trim() || 'Fixture'} copy`, all.map(f => f.name));
    await this.addFixture({...this.draft, name, id: slugifyFixtureId(name, all.map(f => f.id))});
  }

  private async addFixture(f: Fixture) {
    this.errorMsg = '';
    this.noticeMsg = '';
    if (await this.persist(f)) {
      this.selectedId = f.id;
      this.pendingCameraReset = true;
    }
    this.loadDraft();
    this.render();
  }

  private async deleteSelected() {
    if (fixtureEditingLocked() || !this.draft) return;
    this.clearNameTimer();
    const id = this.draft.id;
    const ids = getFixtures().map(f => f.id);
    const next = ids[ids.indexOf(id) + 1] ?? ids[ids.indexOf(id) - 1] ?? '';
    this.errorMsg = '';
    this.noticeMsg = '';
    this.savingOwn = true;
    try {
      await deleteFixture(id);
    } finally {
      this.savingOwn = false;
    }
    this.selectedId = next;
    this.pendingCameraReset = true;
    this.loadDraft();
    this.render();
  }

  private clearNameTimer() {
    if (this.nameTimer !== null) {
      clearTimeout(this.nameTimer);
      this.nameTimer = null;
    }
  }

  /** Saves a pending name edit at once ([R310], [R311] read the library after it). */
  private flushName() {
    if (this.nameTimer === null) return;
    this.clearNameTimer();
    void this.saveName();
  }

  private async saveName() {
    const d = this.draft;
    if (!d || fixtureEditingLocked()) return;
    const name = d.name.trim();
    if (!name) {
      this.showError('Enter a fixture name.');
      return;
    }
    const stored = getFixture(d.id);
    if (stored && stored.name == name) return;
    if (stored) await this.persist({...stored, name});
    this.renderList();
  }

  /** Applies one size edit when valid ([M79]); returns false (old value kept) otherwise. */
  private applySize(field: string, raw: string, opts: { auto?: boolean, label: string }): boolean {
    const d = this.draft;
    if (!d) return false;
    const trimmed = raw.trim();
    let mm: number | undefined;
    if (opts.auto && (trimmed == '' || Number(trimmed) === 0)) {
      mm = undefined;
    } else {
      const x = Number(trimmed);
      if (trimmed == '' || !Number.isFinite(x) || x <= 0) {
        this.showError(`${opts.label} must be more than ${formatLimit(0)}.`);
        return false;
      }
      mm = roundMm(currentToMm(x));
    }
    const next = {...d} as any;
    if (mm == undefined) delete next[field];
    else next[field] = mm;
    const err = d.kind == 'vise' ? viseSizeError(next as ViseFixtureParams) : chuckSizeError(next as ChuckFixtureParams);
    if (err) {
      const label = d.kind == 'vise' ? VISE_LABELS[err.field as ViseSizeField] : CHUCK_FIELDS.find(c => c.field == err.field)!.label;
      this.showError(`${label} must be ${err.rel == 'more' ? 'more' : 'less'} than ${formatLimit(err.limitMm)}.`);
      return false;
    }
    this.commit(next as Fixture);
    return true;
  }

  private commit(next: Fixture) {
    this.draft = {...next, name: this.draft?.name ?? next.name};
    this.errorMsg = '';
    this.updateBanners();
    this.updatePreview();
    const stored = getFixture(next.id);
    void this.persist({...next, name: stored?.name ?? next.name});
  }

  // ---- Dropbox ([R310]–[R312])

  private dropboxAllowed(): boolean {
    return !fixtureEditingLocked() && !this.dropboxBusy && dropbox.connected() && !this.closed;
  }

  private showNotice(text: string) {
    this.noticeMsg = text;
    messages.info(text);
  }

  private confirmExport() {
    if (!this.dropboxAllowed()) return;
    this.flushName();
    const n = getFixtures().length;
    new ConfirmDialog(`Export ${fixtureCount(n)} to Dropbox? This replaces /TouchNC/fixtures.json.`,
        () => void this.exportToDropbox(), {title: 'Export fixtures', confirmLabel: 'Export', cancelLabel: 'Cancel', danger: false});
  }

  private async exportToDropbox() {
    if (!this.dropboxAllowed()) return;
    this.errorMsg = '';
    this.noticeMsg = '';
    this.dropboxBusy = 'export';
    this.render();
    try {
      const fixtures = getFixtures();
      await exportFixturesToDropbox(dropbox, fixtures);
      this.showNotice(`Exported ${fixtureCount(fixtures.length)} to Dropbox`);
    } catch (err) {
      this.errorMsg = `Cannot export fixtures to Dropbox: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.dropboxBusy = null;
      if (!this.closed) this.render();
    }
  }

  private async importFromDropbox() {
    if (!this.dropboxAllowed()) return;
    this.flushName();
    this.dropboxBusy = 'import';
    this.errorMsg = '';
    this.noticeMsg = '';
    this.render();
    let fixtures: Fixture[];
    try {
      fixtures = await fetchFixturesFromDropbox(dropbox);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errorMsg = err instanceof DropboxError ? `Cannot import fixtures from Dropbox: ${msg}` : msg;
      return;
    } finally {
      this.dropboxBusy = null;
      if (!this.closed) this.render();
    }
    if (this.closed || fixtureEditingLocked()) return;
    const replaced = fixtures.filter(f => getFixture(f.id)).length;
    const text = `Import ${fixtureCount(fixtures.length)} from Dropbox?`
        + (replaced ? ` ${replaced} will replace existing fixtures with the same ID.` : '');
    new ConfirmDialog(text, () => void this.applyImport(fixtures),
        {title: 'Import fixtures', confirmLabel: 'Import', cancelLabel: 'Cancel', danger: replaced > 0});
  }

  private async applyImport(fixtures: Fixture[]) {
    if (this.closed || fixtureEditingLocked()) return;
    this.savingOwn = true;
    let res;
    try {
      res = await importFixtures(fixtures);
    } finally {
      this.savingOwn = false;
    }
    if (this.closed) return;
    if (!res.ok) {
      this.errorMsg = `Cannot import fixtures from Dropbox: ${res.error}`;
      this.render();
      return;
    }
    if (!getFixture(this.selectedId)) this.selectedId = getFixtures()[0]?.id ?? '';
    this.pendingCameraReset = true;
    this.loadDraft();
    this.errorMsg = '';
    this.showNotice(`Imported ${fixtureCount(fixtures.length)} (${res.replaced} replaced)`);
    this.render();
  }

  // ---- Rendering

  private showError(msg: string) {
    this.errorMsg = msg;
    this.updateBanners();
  }

  private updateBanners() {
    if (this.errorMsg) this.noticeMsg = '';
    this.errorEl.textContent = this.errorMsg;
    this.errorEl.style.display = this.errorMsg ? 'block' : 'none';
    this.noticeEl.textContent = this.noticeMsg;
    this.noticeEl.style.display = this.noticeMsg ? 'block' : 'none';
  }

  private render() {
    if (this.closed) return;
    const locked = fixtureEditingLocked();
    this.newViseBtn.disabled = locked;
    this.newChuckBtn.disabled = locked;
    this.dupBtn.disabled = locked || !this.draft;
    this.delBtn.disabled = locked || !this.draft;
    const connected = dropbox.connected();
    const syncBtn = (btn: HTMLButtonElement, kind: 'export' | 'import', idle: string, busy: string) => {
      btn.disabled = locked || !connected || this.dropboxBusy != null;
      btn.classList.toggle(iconBtnBusyClass.name, this.dropboxBusy == kind);
      btn.title = this.dropboxBusy == kind ? busy : connected ? idle : CONNECT_DROPBOX_TITLE;
    };
    syncBtn(this.exportBtn, 'export', EXPORT_TITLE, 'Exporting\u2026');
    syncBtn(this.importBtn, 'import', IMPORT_TITLE, 'Importing\u2026');
    this.renderList();
    this.renderSide(locked);
    this.updateBanners();
    this.updatePreview();
  }

  private renderList() {
    const rows = getFixtures().map(f => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = listRowClass.name;
      row.dataset.fixtureId = f.id;
      if (f.id == this.selectedId) row.classList.add(listRowSelectedClass.name);
      const name = document.createElement('span');
      name.className = listRowNameClass.name;
      name.textContent = this.draft?.id == f.id ? (this.draft.name.trim() || f.name) : f.name;
      row.title = f.kind == 'vise' ? 'Vise' : `${f.jawCount}-jaw chuck`;
      row.append(name);
      row.onclick = () => {
        beep();
        this.select(f.id);
      };
      return row;
    });
    const scrollTop = this.listPane.scrollTop;
    this.listPane.replaceChildren(...(rows.length ? rows : [panel('', emptyHintClass, 'No fixtures yet')]));
    this.listPane.scrollTop = scrollTop;
  }

  private renderSide(locked: boolean) {
    const d = this.draft;
    if (!d) {
      this.sideEl.replaceChildren(panel('', emptyHintClass, 'Select a fixture'));
      return;
    }
    const nameInput = trackInputFocus(document.createElement('input'));
    nameInput.id = 'fixture-name';
    nameInput.type = 'text';
    nameInput.maxLength = 60;
    nameInput.className = settingsInputClass.name;
    nameInput.value = d.name;
    nameInput.placeholder = 'Fixture name';
    nameInput.title = 'Rename fixture';
    nameInput.disabled = locked;
    nameInput.oninput = () => {
      if (this.draft) this.draft.name = nameInput.value;
      this.errorMsg = '';
      this.updateBanners();
      this.renderList();
      this.clearNameTimer();
      this.nameTimer = setTimeout(() => {
        this.nameTimer = null;
        void this.saveName();
      }, 400);
    };
    nameInput.onchange = () => this.flushName();
    nameInput.onblur = () => this.flushName();
    const nameLbl = document.createElement('label');
    nameLbl.className = settingsLabelClass.name;
    nameLbl.htmlFor = nameInput.id;
    nameLbl.textContent = 'Name';

    const typeSel = selectField({
      id: 'fixture-type',
      options: d.kind == 'vise'
        ? [{value: 'kurt', label: 'Kurt vise'}, {value: 'plain', label: 'Plain vise'}]
        : [{value: '3', label: '3-jaw chuck'}, {value: '4', label: '4-jaw chuck'}],
      value: d.kind == 'vise' ? d.style : String(d.jawCount),
      disabled: locked,
      ariaLabel: 'Type',
      css: selectInlineClass,
      onChange: val => {
        if (fixtureEditingLocked() || !this.draft) return;
        const cur = this.draft;
        this.commit(cur.kind == 'vise'
          ? {...cur, style: val == 'plain' ? 'plain' : 'kurt'}
          : {...cur, jawCount: val == '4' ? 4 : 3});
      },
    });

    const rows: HTMLElement[] = [
      panel('', settingsInputRowClass, [nameLbl, nameInput]),
      selectRow('Type', typeSel),
    ];
    const numRow = (field: string, label: string, title: string, get: () => number | undefined, auto = false) => {
      const text = () => {
        const v = get();
        return v == undefined ? 'Auto' : `${formatInputNum(v)} ${isInchMode() ? 'in' : 'mm'}`;
      };
      const btn = numFieldButton({
        id: `fixture-${field.replace(/Mm$/, '').replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`,
        label,
        title,
        valueText: text(),
        getNumpadValue: () => get() == undefined ? '' : formatInputNum(get()!),
        type: NumpadType.FLOAT,
        variant: 'inline',
        disabled: locked,
        onBeforeOpen: () => !fixtureEditingLocked() && this.draft != null,
        onCommit: raw => {
          if (fixtureEditingLocked() || !this.draft) return;
          const v = get();
          if (v != undefined && raw.trim() == formatInputNum(v)) return;  // re-entering the shown value keeps exact mm
          if (!this.applySize(field, raw, {auto, label})) return;
          btn.querySelector('.' + numFieldInlineValueClass.name)!.textContent = text();
        },
      });
      return btn;
    };
    if (d.kind == 'vise') {
      for (const k of VISE_SIZE_FIELDS) {
        rows.push(numRow(k, VISE_LABELS[k], VISE_TITLES[k], () => (this.draft as ViseFixtureParams | null)?.[k]));
      }
    } else {
      for (const c of CHUCK_FIELDS) {
        rows.push(numRow(c.field, c.label, c.title, () => (this.draft as ChuckFixtureParams | null)?.[c.field], c.auto));
      }
      const stepsSel = selectField({
        id: 'fixture-jaw-steps',
        options: [{value: '1', label: '1'}, {value: '2', label: '2'}, {value: '3', label: '3'}],
        value: String(d.jawSteps),
        disabled: locked,
        ariaLabel: 'Jaw steps',
        css: selectInlineClass,
        onChange: val => {
          if (fixtureEditingLocked() || this.draft?.kind != 'chuck') return;
          this.commit({...this.draft, jawSteps: Number(val) as FixtureJawSteps});
        },
      });
      rows.push(selectRow('Jaw steps', stepsSel));
    }
    this.sideEl.replaceChildren(...rows);
  }

  private updatePreview() {
    this.viewer?.setFixture(this.draft ?? undefined, this.pendingCameraReset);
    this.pendingCameraReset = false;
  }
}

let activeDialog: FixturesDialog | null = null;

/** Opens [U97] on `fixtureId` (or the first fixture); an open dialog selects it instead ([R309]). */
export function openFixturesDialog(fixtureId?: string): void {
  if (activeDialog) {
    if (fixtureId) activeDialog.select(fixtureId);
    return;
  }
  new FixturesDialog(fixtureId);
}

/** The CAM top-bar `Fixtures` button (`#cam-fixtures-btn`, [U98]), disabled while {ProgramLocked}. */
export function fixturesButton(onOpen: () => void = () => openFixturesDialog()): HTMLButtonElement {
  const btn = labelledButton('cam-fixtures-btn', Icon.holder, 'Fixtures', 'Manage workholding fixtures', () => onOpen());
  // a vise glyph in place of the holder icon, sized like the other labelled icons
  const old = btn.querySelector('svg');
  if (old) {
    const glyph = kindIcon('vise', false);
    glyph.setAttribute('class', old.getAttribute('class') ?? '');
    glyph.setAttribute('width', '1.3em');
    glyph.setAttribute('height', '1.3em');
    // the vise drawing spans y 7–21: centre the viewBox on it so it lines up with the label
    glyph.setAttribute('viewBox', '0 2 24 24');
    old.replaceWith(glyph);
  }
  const update = () => {
    const locked = fixtureEditingLocked();
    if (btn.disabled != locked) btn.disabled = locked;
  };
  connectionChannel.register(update, 'cam-fixtures-btn');
  statusReportChannel.register(e => {
    if (e.nameChanged()) update();
  }, 'cam-fixtures-btn');
  update();
  return btn;
}

// ---- Styles (the tool holder dialog's layout, [U89])

const dialogBoxClass = cssClass("fixturesDialogBox", css`
  width: min(94vw, 880px);
  max-height: calc(100vh - 24px);
`)

const bodyClass = cssClass("fixturesBody", css`
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  gap: 16px;
  min-height: 0;
  height: min(460px, calc(100vh - 155px));
  max-height: calc(100vh - 155px);
  overflow: hidden;
`)

const listPaneClass = cssClass("fixturesListPane", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
`)

const listActionsClass = cssClass("fixturesListActions", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 4px;
`)

const listActionsRowClass = cssClass("fixturesListActionsRow", css`
  display: flex;
  gap: 6px;
`)

const iconBtnClass = cssClass("fixturesIconBtn", css`
  flex: 1 1 0;
  min-width: 0;
  height: var(--ctrl-md);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
`)

globalCss('@keyframes fixturesPulse', css`
  from { opacity: 1; }
  to { opacity: 0.45; }
`);

const iconBtnBusyClass = cssClass("fixturesIconBtnBusy", css`
  animation: fixturesPulse 1s ease-in-out infinite alternate;
`)

const listClass = cssClass("fixturesList", css`
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  min-height: 0;
  flex: 1;
`)

const listRowClass = cssClass("fixturesListRow", css`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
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

const listRowSelectedClass = cssClass("fixturesListRowSelected", css`
  border-color: var(--accent);
  background: var(--btn-on-bg);
`)

const listRowNameClass = cssClass("fixturesListRowName", css`
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
`)

const detailClass = cssClass("fixturesDetail", css`
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  min-height: 0;
`)

const errorClass = cssClass("fixturesError", css`
  display: none;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--danger-soft);
  border: 1px solid var(--danger);
  color: var(--msg-error);
  font-size: 0.9em;
  text-align: left;
`)

const noticeClass = cssClass("fixturesNotice", css`
  display: none;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--success-soft);
  border: 1px solid var(--success);
  color: var(--msg-info);
  font-size: 0.9em;
  text-align: left;
`)

const workspaceClass = cssClass("fixturesWorkspace", css`
  display: grid;
  grid-template-columns: minmax(220px, 1fr) minmax(260px, 1fr);
  gap: 12px;
  flex: 1;
  min-height: 0;
`)

const previewWrapClass = cssClass("fixturesPreview", css`
  display: flex;
  flex-direction: column;
  background: var(--viewer-bg);
  border-radius: var(--radius-md);
  min-height: 0;
  min-width: 0;
  overflow: hidden;
`)

const previewStageClass = cssClass("fixturesPreviewStage", css`
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
`)

// Right column: name, type and size rows without boxes ([P10]), scrolling when tall.
const sideClass = cssClass("fixturesSide", css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
`)

cssClass("fixturesSide .numFieldInline:not(:disabled), .fixturesSide .selectRow:not(:has(select:disabled)), "
    + ".fixturesSide .settingsInputRow:not(:has(input:disabled))", css`
  background: var(--card-header);
`)

cssClass("fixturesSide .numFieldInline:hover:not(:disabled), "
    + ".fixturesSide .selectRow:hover:not(:has(select:disabled)), "
    + ".fixturesSide .settingsInputRow:hover:not(:has(input:disabled))", css`
  background: var(--menu-hover);
`)

const emptyHintClass = cssClass("fixturesEmptyHint", css`
  color: var(--muted);
  font-size: 0.85em;
  padding: 6px 4px;
  text-align: left;
`)
