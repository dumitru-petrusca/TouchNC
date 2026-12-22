import {element, panel, toggleFullscreen} from '../ui';
import {btnIcon, button} from '../button';
import {Icon} from '../icons';
import {css, CssClass, cssClass} from '../commonStyles';
import {
  settingsActionsClass, settingsHeaderBarClass, settingsIconActionClass, settingsPageTitleClass,
} from '../../config/settingsStyles';
import {Numpad, NumpadType} from '../numpad';
import {InputDialog} from '../../dialog/inputdlg';
import {currentToMm, isInchMode, mmToCurrent} from '../../machine/modal';
import {isOffline} from '../../http/connection';
import {machineLocked} from '../../cam/camTools';
import {TOOL_MATERIAL_OPTIONS} from '../../machine/tools';
import {
  buildMaterialFromTemplate, MachineCuttingProfile, MATERIAL_TEMPLATES, MaterialPreset, nextCutId,
  REFERENCE_TOOL_CATEGORIES, ReferenceCut, ReferenceToolCategory,
} from '../../cam/feedsSpeeds';
import {getMachineProfile, resetMachineProfile, saveMachineProfile} from '../../cam/machineProfile';
import {connectionChannel, machineProfileChannel, modalChannel, statusReportChannel} from '../../events/eventbus';

/**
 * Full-page Feeds & Speeds tab (`#feeds-page`, [U91], [R270], [P10]):
 * - Settings-style top title bar ("Feeds & Speeds" + fullscreen icon button).
 * - Clean single-row toolbar: material pills on the left; "+ Add material" dropdown, "+ Add cut",
 *   "Delete", and "Reset" on the right.
 * - Full-width borderless reference-cuts table with subtle horizontal row separators.
 * - Every numeric cell is a touch-sized button opening `Numpad` (`FLOAT` or `INTEGER`) that
 *   auto-saves immediately to `machine.json` and localStorage cache.
 */

function lengthUnit(): string {
  return isInchMode() ? 'in' : 'mm';
}

function feedUnit(): string {
  return isInchMode() ? 'ipm' : 'mm/min';
}

function fmtLength(mm: number): string {
  const v = mmToCurrent(mm);
  return String(+v.toFixed(isInchMode() ? 4 : 3));
}

function fmtFeed(mmPerMin: number): string {
  const v = mmToCurrent(mmPerMin);
  return String(+v.toFixed(isInchMode() ? 2 : 0));
}

function feedsLocked(): boolean {
  return !isOffline() && machineLocked();
}

class FeedsPage {
  readonly element: HTMLElement;
  private readonly headerEl = panel('', settingsHeaderBarClass, [
    element('div', '', settingsPageTitleClass, 'Feeds & Speeds'),
    panel('', settingsActionsClass, [
      button('feeds-fullscreen', btnIcon(Icon.fullscreen), 'Toggle Fullscreen', toggleFullscreen, '', settingsIconActionClass),
    ]),
  ]);
  private readonly toolbarEl = panel('feeds-toolbar', toolbarClass);
  private readonly materialsEl = panel('cam-machine-materials', materialsBarClass);
  private readonly actionsEl = panel('feeds-actions', toolbarActionsClass);
  private readonly tableWrapEl = panel('', tableWrapClass);

  private profile: MachineCuttingProfile;
  private selectedMaterialId: string;
  private savingOwn = false;
  private closeAddMenu?: () => void;

  constructor() {
    this.profile = getMachineProfile();
    this.selectedMaterialId = this.profile.materials[0]?.id ?? '';

    this.toolbarEl.append(this.materialsEl, this.actionsEl);
    this.element = panel('feeds-page', pageClass, [this.headerEl, this.toolbarEl, this.tableWrapEl]);

    machineProfileChannel.register(() => {
      if (this.savingOwn) return;
      this.profile = getMachineProfile();
      if (!this.profile.materials.some(m => m.id == this.selectedMaterialId)) {
        this.selectedMaterialId = this.profile.materials[0]?.id ?? '';
      }
      this.render();
    }, 'feeds-page');

    modalChannel.register(e => {
      if (e.unitsChanged()) this.render();
    }, 'feeds-page');

    statusReportChannel.register(e => {
      if (e.nameChanged()) this.render();
    }, 'feeds-page');

    connectionChannel.register(() => {
      this.render();
    }, 'feeds-page');

    this.render();
  }

  private currentMaterial(): MaterialPreset | undefined {
    return this.profile.materials.find(m => m.id == this.selectedMaterialId) ?? this.profile.materials[0];
  }

  private async persistNow() {
    if (feedsLocked()) return;
    this.savingOwn = true;
    try {
      await saveMachineProfile(this.profile);
    } finally {
      this.savingOwn = false;
    }
  }

  private render() {
    const locked = feedsLocked();
    this.renderMaterials();
    this.renderActions(locked);
    this.renderCutsTable(locked);
  }

  private renderMaterials() {
    const pills: HTMLElement[] = [];
    for (const m of this.profile.materials) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = matPillClass.name;
      pill.dataset.materialId = m.id;
      const active = m.id == this.selectedMaterialId;
      if (active) pill.classList.add(matPillActiveClass.name);
      pill.setAttribute('aria-pressed', String(active));
      pill.textContent = m.name;
      pill.onclick = () => {
        this.selectedMaterialId = m.id;
        this.render();
      };
      pills.push(pill);
    }

    this.materialsEl.replaceChildren(...pills);
  }

  private buildAddMaterialControl(locked: boolean): HTMLElement {
    const existingNames = new Set(this.profile.materials.map(m => m.name.toLowerCase()));
    const existingIds = new Set(this.profile.materials.map(m => m.id));
    const items: HTMLButtonElement[] = [];

    const popup = panel('cam-machine-add-material-menu', addMatMenuClass);
    popup.setAttribute('role', 'menu');
    popup.hidden = true;

    let close = () => {};

    const trigger = button('cam-machine-add-material', '+ Add material', 'Add a workpiece material preset', () => {
      if (feedsLocked()) return;
      if (!popup.hidden) return close();
      popup.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', outside, true);
      document.addEventListener('click', outside, true);
      document.addEventListener('keydown', escape);
      this.closeAddMenu = close;
    }, '', addCutBtnClass);
    trigger.disabled = locked;
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-controls', popup.id);
    trigger.setAttribute('aria-expanded', 'false');

    const anchor = panel('', addMatAnchorClass, [trigger, popup]);

    const outside = (e: Event) => {
      if (!anchor.contains(e.target as Node)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key == 'Escape') {
        close();
        trigger.focus();
      }
    };
    close = () => {
      popup.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('click', outside, true);
      document.removeEventListener('keydown', escape);
      if (this.closeAddMenu == close) this.closeAddMenu = undefined;
    };

    anchor.addEventListener('focusout', e => {
      if (e.relatedTarget instanceof Node && !anchor.contains(e.relatedTarget)) close();
    });

    for (const tmpl of MATERIAL_TEMPLATES) {
      if (existingNames.has(tmpl.name.toLowerCase()) || existingIds.has(tmpl.id)) continue;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = addMatItemClass.name;
      item.setAttribute('role', 'menuitem');
      item.dataset.templateId = tmpl.id;
      item.textContent = tmpl.name;
      item.onclick = () => {
        close();
        if (feedsLocked()) return;
        const created = buildMaterialFromTemplate(tmpl, this.profile.materials, this.profile);
        this.profile.materials.push(created);
        this.selectedMaterialId = created.id;
        this.render();
        void this.persistNow();
      };
      items.push(item);
    }

    const customItem = document.createElement('button');
    customItem.type = 'button';
    customItem.className = `${addMatItemClass.name} ${addMatCustomItemClass.name}`;
    customItem.setAttribute('role', 'menuitem');
    customItem.dataset.templateId = '__custom__';
    customItem.textContent = 'Custom\u2026';
    customItem.onclick = () => {
      close();
      if (feedsLocked()) return;
      new InputDialog('New material', 'Material name', '', rawName => {
        const name = rawName.trim();
        if (!name || feedsLocked()) return;
        const created = buildMaterialFromTemplate(
            {name, rpmScale: 1, feedScale: 1, stepdownScale: 1},
            this.profile.materials,
            this.profile,
        );
        this.profile.materials.push(created);
        this.selectedMaterialId = created.id;
        this.render();
        void this.persistNow();
      });
    };
    items.push(customItem);

    popup.replaceChildren(...items);
    return anchor;
  }

  private renderActions(locked: boolean) {
    this.closeAddMenu?.();
    const mat = this.currentMaterial();
    const addMaterialControl = this.buildAddMaterialControl(locked);

    const addCutBtn = button('cam-machine-add-cut', '+ Add cut', 'Add a reference cut row to this material', () => {
      if (feedsLocked() || !mat) return;
      const last = mat.cuts[mat.cuts.length - 1];
      const next: ReferenceCut = {
        id: nextCutId(mat.cuts.map(c => c.id)),
        category: last?.category ?? 'endmill',
        diameterMm: 6.35,
        flutes: last?.flutes ?? 3,
        cutterMaterial: last?.cutterMaterial ?? 'Carbide',
        spindleRpm: last?.spindleRpm ?? 5000,
        feedMmPerMin: last?.feedMmPerMin ?? 800,
        plungeFeedMmPerMin: last?.plungeFeedMmPerMin ?? 200,
        stepdownMm: last?.stepdownMm ?? 3,
        stepoverPct: last?.stepoverPct ?? 40,
      };
      mat.cuts.push(next);
      this.renderCutsTable(feedsLocked());
      void this.persistNow();
    }, '', addCutBtnClass);
    addCutBtn.disabled = locked || !mat;

    const delBtn = button('cam-machine-delete-material', 'Delete', 'Delete active material', () => {
      if (feedsLocked() || !mat || this.profile.materials.length <= 1) return;
      const idx = this.profile.materials.findIndex(m => m.id == mat.id);
      if (idx < 0) return;
      this.profile.materials.splice(idx, 1);
      this.selectedMaterialId = this.profile.materials[Math.max(0, idx - 1)].id;
      this.render();
      void this.persistNow();
    }, '', dangerBtnClass);
    delBtn.disabled = locked || !mat || this.profile.materials.length <= 1;

    const resetBtn = button('cam-machine-reset', 'Reset', 'Restore built-in starter materials and reference cuts', async () => {
      if (feedsLocked()) return;
      this.savingOwn = true;
      try {
        this.profile = await resetMachineProfile();
        this.selectedMaterialId = this.profile.materials[0]?.id ?? '';
        this.render();
      } finally {
        this.savingOwn = false;
      }
    }, '', resetBtnClass);
    resetBtn.disabled = locked;

    this.actionsEl.replaceChildren(addMaterialControl, addCutBtn, delBtn, resetBtn);
  }

  private renderCutsTable(locked: boolean) {
    const mat = this.currentMaterial();
    if (!mat) {
      this.tableWrapEl.replaceChildren();
      return;
    }
    const table = document.createElement('table');
    table.id = 'cam-machine-cuts-table';
    table.className = cutsTableClass.name;

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    const lu = lengthUnit();
    const fu = feedUnit();
    const cols: { label: string; numeric?: boolean }[] = [
      {label: 'Tool'},
      {label: `\u00d8 (${lu})`, numeric: true},
      {label: 'FL', numeric: true},
      {label: 'Cutter'},
      {label: 'RPM', numeric: true},
      {label: `Feed (${fu})`, numeric: true},
      {label: 'Plunge', numeric: true},
      {label: `Stepdown (${lu})`, numeric: true},
      {label: 'Stepover %', numeric: true},
      {label: ''},
    ];
    for (const col of cols) {
      const th = document.createElement('th');
      th.textContent = col.label;
      if (col.numeric) th.className = colNumHeadClass.name;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    if (mat.cuts.length == 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 10;
      td.className = emptyRowClass.name;
      td.textContent = 'No reference cuts yet.';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (let i = 0; i < mat.cuts.length; i++) {
        tbody.appendChild(this.renderCutRow(mat, mat.cuts[i], i, locked));
      }
    }
    table.appendChild(tbody);
    this.tableWrapEl.replaceChildren(table);
  }

  private renderCutRow(mat: MaterialPreset, cut: ReferenceCut, rowIdx: number, locked: boolean): HTMLTableRowElement {
    const tr = document.createElement('tr');
    tr.dataset.cutId = cut.id;

    const tdWrap = (el: HTMLElement, cls?: CssClass) => {
      const td = document.createElement('td');
      if (cls) td.className = cls.name;
      td.appendChild(el);
      return td;
    };

    // Tool category select
    const catSel = document.createElement('select');
    catSel.className = cellSelectClass.name;
    catSel.dataset.field = 'category';
    catSel.disabled = locked;
    for (const opt of REFERENCE_TOOL_CATEGORIES) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      catSel.appendChild(o);
    }
    catSel.value = cut.category;
    catSel.onchange = () => {
      if (feedsLocked()) return;
      cut.category = catSel.value as ReferenceToolCategory;
      void this.persistNow();
    };

    // Cutter material select
    const cmatSel = document.createElement('select');
    cmatSel.className = cellSelectClass.name;
    cmatSel.dataset.field = 'cutterMaterial';
    cmatSel.disabled = locked;
    for (const m of TOOL_MATERIAL_OPTIONS) {
      const o = document.createElement('option');
      o.value = m;
      o.textContent = m;
      cmatSel.appendChild(o);
    }
    cmatSel.value = cut.cutterMaterial;
    cmatSel.onchange = () => {
      if (feedsLocked()) return;
      cut.cutterMaterial = cmatSel.value;
      void this.persistNow();
    };

    const feedNumpadType = isInchMode() ? NumpadType.FLOAT : NumpadType.INTEGER;

    const numCell = (
      field: string,
      title: string,
      getValueText: () => string,
      type: NumpadType,
      min: number,
      max: number,
      onCommit: (v: number) => void,
    ) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = cellNumBtnClass.name;
      b.dataset.field = field;
      b.title = title;
      b.textContent = getValueText();
      b.disabled = locked;
      b.onclick = () => {
        if (feedsLocked()) return;
        new Numpad(type, () => getValueText(), raw => {
          if (feedsLocked()) return;
          const x = Number(raw.trim());
          if (!Number.isFinite(x) || x < min || x > max) return;
          onCommit(x);
          b.textContent = getValueText();
          void this.persistNow();
        });
      };
      return tdWrap(b, cellNumTdClass);
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = rowDelBtnClass.name;
    delBtn.dataset.action = 'remove-cut';
    delBtn.textContent = '\u00d7';
    delBtn.title = 'Remove reference cut';
    delBtn.disabled = locked;
    delBtn.onclick = () => {
      if (feedsLocked()) return;
      mat.cuts.splice(rowIdx, 1);
      this.renderCutsTable(feedsLocked());
      void this.persistNow();
    };

    tr.append(
      tdWrap(catSel),
      numCell('diameter', `Diameter (${lengthUnit()})`, () => fmtLength(cut.diameterMm), NumpadType.FLOAT, 0.01, 500, v => {
        cut.diameterMm = currentToMm(v);
      }),
      numCell('flutes', 'Flutes', () => String(cut.flutes), NumpadType.INTEGER, 1, 32, v => {
        cut.flutes = Math.max(1, Math.round(v));
      }),
      tdWrap(cmatSel),
      numCell('rpm', 'Spindle RPM', () => String(Math.round(cut.spindleRpm)), NumpadType.INTEGER, 50, 100000, v => {
        cut.spindleRpm = Math.round(v);
      }),
      numCell('feed', `Feed (${feedUnit()})`, () => fmtFeed(cut.feedMmPerMin), feedNumpadType, 0.1, 50000, v => {
        cut.feedMmPerMin = Math.round(currentToMm(v));
      }),
      numCell('plunge', `Plunge (${feedUnit()})`, () => fmtFeed(cut.plungeFeedMmPerMin), feedNumpadType, 0.1, 50000, v => {
        cut.plungeFeedMmPerMin = Math.round(currentToMm(v));
      }),
      numCell('stepdown', `Stepdown (${lengthUnit()})`, () => fmtLength(cut.stepdownMm), NumpadType.FLOAT, 0.01, 500, v => {
        cut.stepdownMm = currentToMm(v);
      }),
      numCell('stepover', 'Stepover (%)', () => String(Math.round(cut.stepoverPct)), NumpadType.INTEGER, 1, 100, v => {
        cut.stepoverPct = Math.round(v);
      }),
      tdWrap(delBtn, cellDelTdClass),
    );
    return tr;
  }
}

/** Builds the top-level Feeds & Speeds tab body (`#feeds-page`, [U91], [R270]). */
export function feedsPanel(): HTMLElement {
  return new FeedsPage().element;
}

// ---- Styles

const pageClass = cssClass("feedsPage", css`
  display: grid;
  grid-template-rows: auto auto minmax(0, 1fr);
  gap: 10px;
  min-height: 0;
  height: 100%;
  padding: 0 10px;
  box-sizing: border-box;
  text-align: left;
`)

const toolbarClass = cssClass("feedsToolbar", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 16px;
`)

const materialsBarClass = cssClass("feedsMaterialsBar", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
`)

const toolbarActionsClass = cssClass("feedsToolbarActions", css`
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  flex-shrink: 0;
`)

const matPillClass = cssClass("feedsMatPill", css`
  height: 44px;
  padding: 0 18px;
  border-radius: 22px;
  border: none;
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--text-small);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  touch-action: manipulation;
`)

const matPillActiveClass = cssClass("feedsMatPillActive", css`
  background: #2f74d0;
  color: #ffffff;
`)

const addMatAnchorClass = cssClass("feedsAddMatAnchor", css`
  position: relative;
  display: inline-flex;
`)

const addMatMenuClass = cssClass("feedsAddMatMenu", css`
  position: absolute;
  z-index: 35;
  top: calc(100% + 5px);
  left: 0;
  min-width: 220px;
  max-height: min(60vh, 420px);
  overflow: hidden auto;
  background: var(--menu-bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.32);
`)

const addMatItemClass = cssClass("feedsAddMatItem", css`
  display: block;
  width: 100%;
  min-height: 44px;
  padding: 8px 16px;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: var(--text-small);
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
`)

cssClass("feedsAddMatItem:hover, .feedsAddMatItem:focus-visible", css`
  background: var(--menu-hover);
  outline: none;
`)

const addMatCustomItemClass = cssClass("feedsAddMatCustomItem", css`
  border-top: 1px solid var(--row-sep);
  font-weight: 600;
`)

const addCutBtnClass = cssClass("feedsAddCutBtn", css`
  width: auto;
  height: 44px;
  padding: 0 16px;
  border-radius: 8px;
  font-size: var(--text-small);
  font-weight: 600;
  background-color: #2f74d0;
  color: #ffffff;
  white-space: nowrap;
`)

const dangerBtnClass = cssClass("feedsDangerBtn", css`
  width: auto;
  height: 44px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: var(--text-small);
  font-weight: 600;
  background-color: #b53434;
  color: #ffffff;
  white-space: nowrap;
`)

const resetBtnClass = cssClass("feedsResetBtn", css`
  width: auto;
  height: 44px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: var(--text-small);
  white-space: nowrap;
`)

const tableWrapClass = cssClass("feedsTableWrap", css`
  flex: 1;
  min-height: 0;
  overflow: auto;
`)

const cutsTableClass = cssClass("feedsCutsTable", css`
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-small);
`)

cssClass("feedsCutsTable th", css`
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg);
  color: var(--muted);
  font-weight: 600;
  font-size: 0.78em;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  text-align: left;
  padding: 10px 8px;
  border-bottom: 1px solid var(--row-sep);
  white-space: nowrap;
`)

const colNumHeadClass = cssClass("feedsColNumHead", css`
  text-align: right;
`)

cssClass("feedsCutsTable td", css`
  padding: 7px 6px;
  border-bottom: 1px solid var(--row-sep);
  vertical-align: middle;
`)

const emptyRowClass = cssClass("feedsEmptyRow", css`
  padding: 28px 12px;
  color: var(--muted);
  text-align: center;
`)

const cellSelectClass = cssClass("feedsCellSelect", css`
  width: 100%;
  min-width: 112px;
  height: 44px;
  padding: 0 10px;
  background: var(--card-bg);
  color: var(--text);
  border: none;
  border-radius: 8px;
  font-size: inherit;
  box-sizing: border-box;
  cursor: pointer;
`)

const cellNumTdClass = cssClass("feedsCellNumTd", css`
  text-align: right;
  white-space: nowrap;
`)

const cellNumBtnClass = cssClass("feedsCellNumBtn", css`
  width: 100%;
  min-width: 72px;
  height: 44px;
  padding: 0 12px;
  border: none;
  border-radius: 8px;
  background: var(--card-bg);
  color: var(--text);
  font-size: inherit;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
`)

cssClass("feedsCellNumBtn:hover:not(:disabled)", css`
  background: var(--menu-hover);
`)

cssClass("feedsCellNumBtn:disabled, .feedsCellSelect:disabled", css`
  opacity: 0.45;
  cursor: default;
`)

const cellDelTdClass = cssClass("feedsCellDelTd", css`
  width: 48px;
  text-align: center;
`)

const rowDelBtnClass = cssClass("feedsRowDelBtn", css`
  width: 40px;
  height: 40px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--muted);
  font-size: 1.25em;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
`)

cssClass("feedsRowDelBtn:hover:not(:disabled)", css`
  background: rgba(181, 52, 52, 0.22);
  color: #f87171;
`)
