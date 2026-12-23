import {element, panel} from '../ui';
import {button, fullscreenButton} from '../button';
import {beep} from '../feedback';
import {btnDangerClass, btnMdClass, btnPrimaryClass, css, CssClass, cssClass} from '../commonStyles';
import {
  numFieldButton, popupMenu, PopupMenuHandle, PopupMenuItem, segmentedControl, selectField,
} from '../controls';
import {
  settingsHeaderBarClass, settingsHeaderMainClass, settingsPageTitleClass,
} from '../../config/settingsStyles';
import {NumpadType} from '../numpad';
import {InputDialog} from '../../dialog/inputdlg';
import {currentToMm, isInchMode, mmToCurrent} from '../../machine/modal';
import {isOffline} from '../../http/connection';
import {machineLocked} from '../../cam/camTools';
import {TOOL_MATERIAL_OPTIONS} from '../../machine/tools';
import {
  autoComputeCut, buildMaterialFromTemplate, MachineCuttingProfile, MATERIAL_TEMPLATES, MaterialPreset,
  nextCutId, REFERENCE_TOOL_CATEGORIES, ReferenceCut, ReferenceToolCategory, setReferenceCutCategory,
} from '../../cam/feedsSpeeds';
import {getMachineProfile, saveMachineProfile} from '../../cam/machineProfile';
import {connectionChannel, machineProfileChannel, modalChannel, statusReportChannel} from '../../events/eventbus';

/**
 * Full-page Feeds & Speeds tab (`#feeds-page`, [U91], [R270], [P10]):
 * - Settings-style top title bar ("Feeds & Speeds" + fullscreen icon button).
 * - Compact single-row 4-number machine profile strip (`Rigidity`, `Spindle`, `Max RPM`, `Max Feed`)
 *   using inline-labelled `numFieldButton`s matching Tools/Settings `--card-bg` style.
 * - Clean single-row toolbar: material pills on the left; "+ Material" dropdown, "- Material",
 *   and "+ Override" on the right.
 * - Full-width borderless per-material overrides table (empty by default: physics engine computes
 *   automatically from machine settings). Adding an override or changing its tool category pre-fills
 *   physics-computed values via `autoComputeCut`.
 * - Every numeric control opens `Numpad` (`FLOAT` or `INTEGER`) and auto-saves immediately to
 *   `machine.json` and localStorage cache.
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

function fmtRigidity(r: number): string {
  return String(+r.toFixed(1));
}

function feedsLocked(): boolean {
  return !isOffline() && machineLocked();
}

class FeedsPage {
  readonly element: HTMLElement;
  private readonly headerEl = panel('', settingsHeaderBarClass, [
    panel('', settingsHeaderMainClass, [
      element('div', '', settingsPageTitleClass, 'Feeds & Speeds'),
    ]),
    fullscreenButton('feeds-fullscreen'),
  ]);
  private readonly machineStripEl = panel('feeds-machine-strip', machineStripClass);
  private readonly toolbarEl = panel('feeds-toolbar', toolbarClass);
  private materialsEl: HTMLElement = panel('cam-machine-materials', materialsBarClass);
  private readonly actionsEl = panel('feeds-actions', toolbarActionsClass);
  private readonly tableWrapEl = panel('', tableWrapClass);

  private profile: MachineCuttingProfile;
  private selectedMaterialId: string;
  private savingOwn = false;
  private addMenu?: PopupMenuHandle;

  constructor() {
    this.profile = getMachineProfile();
    this.selectedMaterialId = this.profile.materials[0]?.id ?? '';

    this.toolbarEl.append(this.materialsEl, this.actionsEl);
    this.element = panel('feeds-page', pageClass, [
      this.headerEl,
      this.machineStripEl,
      this.toolbarEl,
      this.tableWrapEl,
    ]);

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
    this.renderMachineStrip(locked);
    this.renderMaterials();
    this.renderActions(locked);
    this.renderCutsTable(locked);
  }

  private renderMachineStrip(locked: boolean) {
    const feedNumpadType = isInchMode() ? NumpadType.FLOAT : NumpadType.INTEGER;
    const fu = feedUnit();

    const rigidityBtn = numFieldButton({
      id: 'cam-machine-rigidity',
      label: 'Rigidity',
      title: 'Machine rigidity (1\u201310: 1\u20133 light router, 4\u20136 benchtop mill, 7\u201310 rigid mill)',
      valueText: `${fmtRigidity(this.profile.rigidity)} / 10`,
      getNumpadValue: () => fmtRigidity(this.profile.rigidity),
      type: NumpadType.FLOAT,
      variant: 'inline',
      disabled: locked,
      onBeforeOpen: () => !feedsLocked(),
      onCommit: raw => {
        if (feedsLocked()) return;
        const x = Number(raw.trim());
        if (!Number.isFinite(x) || x < 1 || x > 10) return;
        this.profile.rigidity = Math.round(x * 10) / 10;
        this.renderMachineStrip(feedsLocked());
        void this.persistNow();
      },
    });

    const powerBtn = numFieldButton({
      id: 'cam-machine-spindle-power',
      label: 'Spindle',
      title: 'Spindle motor power (W)',
      valueText: `${Math.round(this.profile.spindlePowerW)} W`,
      getNumpadValue: () => String(Math.round(this.profile.spindlePowerW)),
      type: NumpadType.INTEGER,
      variant: 'inline',
      disabled: locked,
      onBeforeOpen: () => !feedsLocked(),
      onCommit: raw => {
        if (feedsLocked()) return;
        const x = Number(raw.trim());
        if (!Number.isFinite(x) || x < 50 || x > 100000) return;
        this.profile.spindlePowerW = Math.round(x);
        this.renderMachineStrip(feedsLocked());
        void this.persistNow();
      },
    });

    const maxRpmBtn = numFieldButton({
      id: 'cam-machine-max-rpm',
      label: 'Max RPM',
      title: 'Maximum spindle speed (RPM)',
      valueText: String(Math.round(this.profile.maxRpm)),
      getNumpadValue: () => String(Math.round(this.profile.maxRpm)),
      type: NumpadType.INTEGER,
      variant: 'inline',
      disabled: locked,
      onBeforeOpen: () => !feedsLocked(),
      onCommit: raw => {
        if (feedsLocked()) return;
        const x = Number(raw.trim());
        if (!Number.isFinite(x) || x < 100 || x > 100000) return;
        this.profile.maxRpm = Math.round(x);
        this.renderMachineStrip(feedsLocked());
        void this.persistNow();
      },
    });

    const maxFeedBtn = numFieldButton({
      id: 'cam-machine-max-feed',
      label: 'Max Feed',
      title: `Maximum feed rate (${fu})`,
      valueText: `${fmtFeed(this.profile.maxFeedMmPerMin)} ${fu}`,
      getNumpadValue: () => fmtFeed(this.profile.maxFeedMmPerMin),
      type: feedNumpadType,
      variant: 'inline',
      disabled: locked,
      onBeforeOpen: () => !feedsLocked(),
      onCommit: raw => {
        if (feedsLocked()) return;
        const x = Number(raw.trim());
        if (!Number.isFinite(x) || x <= 0) return;
        const mm = Math.round(currentToMm(x));
        if (mm < 10 || mm > 100000) return;
        this.profile.maxFeedMmPerMin = mm;
        this.renderMachineStrip(feedsLocked());
        void this.persistNow();
      },
    });

    this.machineStripEl.replaceChildren(rigidityBtn, powerBtn, maxRpmBtn, maxFeedBtn);
  }

  private renderMaterials() {
    const next = segmentedControl({
      id: 'cam-machine-materials',
      variant: 'pills',
      css: materialsBarClass,
      ariaLabel: 'Workpiece materials',
      options: this.profile.materials.map(m => ({
        value: m.id,
        label: m.name,
        dataset: {materialId: m.id},
      })),
      value: this.selectedMaterialId,
      onSelect: id => {
        this.selectedMaterialId = id;
        this.render();
      },
    });
    this.materialsEl.replaceWith(next);
    this.materialsEl = next;
  }

  private buildAddMaterialControl(locked: boolean): HTMLElement {
    const existingNames = new Set(this.profile.materials.map(m => m.name.toLowerCase()));
    const existingIds = new Set(this.profile.materials.map(m => m.id));
    const items: PopupMenuItem[] = [];

    for (const tmpl of MATERIAL_TEMPLATES) {
      if (existingNames.has(tmpl.name.toLowerCase()) || existingIds.has(tmpl.id)) continue;
      items.push({
        label: tmpl.name,
        dataset: {templateId: tmpl.id},
        onClick: () => {
          if (feedsLocked()) return;
          const created = buildMaterialFromTemplate(tmpl, this.profile.materials, this.profile);
          this.profile.materials.push(created);
          this.selectedMaterialId = created.id;
          this.render();
          void this.persistNow();
        },
      });
    }

    items.push({
      label: 'Custom\u2026',
      dataset: {templateId: '__custom__'},
      dividerBefore: true,
      onClick: () => {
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
      },
    });

    this.addMenu = popupMenu({
      triggerId: 'cam-machine-add-material',
      triggerLabel: '+ Material',
      triggerTitle: 'Add a workpiece material preset',
      triggerCss: actionPrimaryClass,
      menuId: 'cam-machine-add-material-menu',
      items,
      disabled: locked,
    });
    return this.addMenu.element;
  }

  private renderActions(locked: boolean) {
    this.addMenu?.close();
    const mat = this.currentMaterial();
    const addMaterialControl = this.buildAddMaterialControl(locked);

    const addCutBtn = button('cam-machine-add-cut', '+ Override', 'Add a tool override row for this material', () => {
      if (feedsLocked() || !mat) return;
      const next = autoComputeCut(
          this.profile,
          mat.name,
          {category: 'endmill'},
          nextCutId(mat.cuts.map(c => c.id)),
      );
      mat.cuts.push(next);
      this.renderCutsTable(feedsLocked());
      void this.persistNow();
    }, '', actionPrimaryClass);
    addCutBtn.disabled = locked || !mat;

    const delBtn = button('cam-machine-delete-material', '- Material', 'Delete active material', () => {
      if (feedsLocked() || !mat || this.profile.materials.length <= 1) return;
      const idx = this.profile.materials.findIndex(m => m.id == mat.id);
      if (idx < 0) return;
      this.profile.materials.splice(idx, 1);
      this.selectedMaterialId = this.profile.materials[Math.max(0, idx - 1)].id;
      this.render();
      void this.persistNow();
    }, '', actionDangerClass);
    delBtn.disabled = locked || !mat || this.profile.materials.length <= 1;

    this.actionsEl.replaceChildren(addMaterialControl, delBtn, addCutBtn);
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

    const tbody = document.createElement('tbody');
    if (mat.cuts.length == 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 10;
      td.className = emptyRowClass.name;
      td.textContent = 'Auto-calculated from machine settings. Tap + Override to customize a specific tool.';
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      const lu = lengthUnit();
      const fu = feedUnit();
      const cols: { label: string; numeric?: boolean }[] = [
        {label: 'Tool'},
        {label: `\u00d8 (${lu})`, numeric: true},
        {label: 'FL', numeric: true},
        {label: 'Cutter'},
        {label: `Feed (${fu})`, numeric: true},
        {label: 'Plunge %', numeric: true},
        {label: `Stepdown (${lu})`, numeric: true},
        {label: 'Stepover %', numeric: true},
        {label: 'RPM', numeric: true},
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
    // A drill feeds only in Z: Feed is its Z feed, Plunge % and Stepover don't apply, Stepdown is the peck.
    const isDrill = cut.category == 'drill';
    tr.dataset.category = cut.category;

    const tdWrap = (el: HTMLElement, cls?: CssClass) => {
      const td = document.createElement('td');
      if (cls) td.className = cls.name;
      td.appendChild(el);
      return td;
    };

    // Tool category select
    const catSel = selectField({
      options: REFERENCE_TOOL_CATEGORIES.map(opt => ({value: opt.value, label: opt.label})),
      value: cut.category,
      disabled: locked,
      css: cellSelectClass,
      onChange: val => {
        if (feedsLocked()) return;
        setReferenceCutCategory(cut, val as ReferenceToolCategory, this.profile, mat.name);
        // Category change refreshes defaults and drill layout: redraw this row.
        tr.replaceWith(this.renderCutRow(mat, cut, rowIdx, feedsLocked()));
        void this.persistNow();
      },
    });
    catSel.dataset.field = 'category';

    // Cutter material select
    const cmatSel = selectField({
      options: TOOL_MATERIAL_OPTIONS.map(m => ({value: m, label: m})),
      value: cut.cutterMaterial,
      disabled: locked,
      css: cellSelectClass,
      onChange: val => {
        if (feedsLocked()) return;
        cut.cutterMaterial = val;
        void this.persistNow();
      },
    });
    cmatSel.dataset.field = 'cutterMaterial';

    const feedNumpadType = isInchMode() ? NumpadType.FLOAT : NumpadType.INTEGER;

    const numCell = (
      field: string,
      title: string,
      getValueText: () => string,
      type: NumpadType,
      min: number,
      max: number,
      onCommit: (v: number) => void,
      prefix?: string,
    ) => {
      // An optional muted prefix labels the value, e.g. `Peck 3`; Numpad edits the bare number.
      const show = (btn: HTMLButtonElement) => {
        if (!prefix) {
          btn.textContent = getValueText();
          return;
        }
        const text = document.createElement('span');
        text.append(element('span', '', cellPrefixClass, prefix), ` ${getValueText()}`);
        btn.replaceChildren(text);
      };
      const b = numFieldButton({
        title,
        valueText: getValueText(),
        getNumpadValue: () => getValueText(),
        type,
        variant: 'inline',
        align: 'right',
        disabled: locked,
        css: cellNumBtnClass,
        onBeforeOpen: () => !feedsLocked(),
        onCommit: raw => {
          if (feedsLocked()) return;
          const x = Number(raw.trim());
          if (!Number.isFinite(x) || x < min || x > max) return;
          onCommit(x);
          show(b);
          void this.persistNow();
        },
      });
      show(b);
      b.dataset.field = field;
      return tdWrap(b, cellNumTdClass);
    };

    // A value a drill doesn't use: a disabled muted dash the size of a value cell, so columns stay aligned.
    const unusedCell = (field: string) => {
      const b = numFieldButton({
        title: 'Not used by drills',
        valueText: '\u2014',
        getNumpadValue: () => '',
        onCommit: () => {},
        variant: 'inline',
        align: 'right',
        disabled: true,
        css: cellNumBtnClass.plus(cellUnusedBtnClass),
        onBeforeOpen: () => false,
      });
      b.dataset.field = field;
      return tdWrap(b, cellNumTdClass);
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = rowDelBtnClass.name;
    delBtn.dataset.action = 'remove-cut';
    delBtn.textContent = '\u00d7';
    delBtn.title = 'Remove override';
    delBtn.disabled = locked;
    delBtn.onclick = () => {
      if (feedsLocked()) return;
      beep();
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
      numCell('feed', `${isDrill ? 'Z feed' : 'Feed'} (${feedUnit()})`, () => fmtFeed(cut.feedMmPerMin), feedNumpadType, 0.1, 50000, v => {
        cut.feedMmPerMin = Math.round(currentToMm(v));
      }),
      isDrill
        ? unusedCell('plungePct')
        : numCell('plungePct', 'Plunge (% of feed)', () => String(Math.round(cut.plungePct)), NumpadType.INTEGER, 1, 100, v => {
          cut.plungePct = Math.round(v);
        }),
      isDrill
        ? numCell('stepdown', `Peck depth (${lengthUnit()})`, () => fmtLength(cut.stepdownMm), NumpadType.FLOAT, 0.01, 500, v => {
          cut.stepdownMm = currentToMm(v);
        }, 'Peck')
        : numCell('stepdown', `Stepdown (${lengthUnit()})`, () => fmtLength(cut.stepdownMm), NumpadType.FLOAT, 0.01, 500, v => {
          cut.stepdownMm = currentToMm(v);
        }),
      isDrill
        ? unusedCell('stepover')
        : numCell('stepover', 'Stepover (%)', () => String(Math.round(cut.stepoverPct)), NumpadType.INTEGER, 1, 100, v => {
          cut.stepoverPct = Math.round(v);
        }),
      numCell('rpm', 'Spindle RPM', () => String(Math.round(cut.spindleRpm)), NumpadType.INTEGER, 50, 100000, v => {
        cut.spindleRpm = Math.round(v);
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
  grid-template-rows: auto auto auto minmax(0, 1fr);
  gap: 10px;
  min-height: 0;
  height: 100%;
  box-sizing: border-box;
  text-align: left;
`)

const machineStripClass = cssClass("feedsMachineStrip", css`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
`)

const toolbarClass = cssClass("feedsToolbar", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 16px;
`)

const materialsBarClass = cssClass("feedsMaterialsBar", css`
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

const toolbarActionBtnClass = cssClass("feedsToolbarActionBtn", css`
  font-size: var(--text-small);
  white-space: nowrap;
`)

const actionPrimaryClass = btnPrimaryClass.plus(btnMdClass).plus(toolbarActionBtnClass);
const actionDangerClass = btnDangerClass.plus(btnMdClass).plus(toolbarActionBtnClass);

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
  white-space: nowrap;
`)

const colNumHeadClass = cssClass("feedsColNumHead", css`
  text-align: right;
`)

cssClass("feedsCutsTable td", css`
  padding: 7px 6px;
  vertical-align: middle;
`)

const emptyRowClass = cssClass("feedsEmptyRow", css`
  padding: 36px 12px;
  color: var(--muted);
  text-align: center;
`)

const cellSelectClass = cssClass("feedsCellSelect", css`
  width: 100%;
  min-width: 112px;
  padding: 0 10px;
  border: none;
  font-size: inherit;
`)

const cellNumTdClass = cssClass("feedsCellNumTd", css`
  text-align: right;
  white-space: nowrap;
`)

const cellNumBtnClass = cssClass("feedsCellNumBtn", css`
  width: 100%;
  min-width: 72px;
  padding: 0 12px;
  font-size: inherit;
`)

// Muted label before a value, e.g. `Peck` in a drill's Stepdown cell.
const cellPrefixClass = cssClass("feedsCellPrefix", css`
  margin-right: 0.15em;
  color: var(--muted);
  font-size: 0.8em;
  font-weight: 600;
`)

// A drill's unused Plunge % / Stepover cell: same box as a value cell, flat with a muted dash.
const cellUnusedBtnClass = cssClass("feedsCellUnusedBtn", css`
  cursor: default;
`)

cssClass("feedsCellUnusedBtn.numFieldInline:disabled", css`
  background: transparent;
  color: var(--muted);
  font-weight: 400;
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
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--muted);
  font-size: 1.25em;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
`)

cssClass("feedsRowDelBtn:hover:not(:disabled)", css`
  background: var(--danger-soft);
  color: #f87171;
`)
