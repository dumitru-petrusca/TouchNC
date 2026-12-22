import {panel} from '../ui';
import {button} from '../button';
import {css, cssClass} from '../commonStyles';
import {DialogShell, dialogButton} from '../../dialog/dialogShell';
import {currentToMm, isInchMode, mmToCurrent} from '../../machine/modal';
import {machineLocked} from '../../cam/camTools';
import {TOOL_MATERIAL_OPTIONS} from '../../machine/tools';
import {
  buildMaterialFromTemplate, MachineCuttingProfile, MATERIAL_TEMPLATES, MaterialPreset, nextCutId,
  REFERENCE_TOOL_CATEGORIES, ReferenceCut, ReferenceToolCategory,
} from '../../cam/feedsSpeeds';
import {getMachineProfile, resetMachineProfile, saveMachineProfile} from '../../cam/machineProfile';
import {machineProfileChannel, modalChannel, statusReportChannel} from '../../events/eventbus';

/**
 * Machine Feeds & Speeds dialog (`#cam-machine-dialog`, [U91], [R270]):
 * - Configure machine spindle RPM & max feed limits.
 * - Manage one or more workpiece materials (switch tabs, add from scaled templates or custom,
 *   rename, delete).
 * - Edit each material's reference cuts in a compact, inline-editable table; changes auto-save
 *   immediately to `machine.json` and localStorage cache.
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

class MachineDialog {
  private readonly shell: DialogShell;
  private readonly limitsEl = panel('cam-machine-limits', limitsBarClass);
  private readonly materialsEl = panel('cam-machine-materials', materialsBarClass);
  private readonly matHeaderEl = panel('', matHeaderClass);
  private readonly tableWrapEl = panel('', tableWrapClass);
  private readonly footerActionsEl = panel('', tableActionsClass);

  private profile: MachineCuttingProfile;
  private selectedMaterialId: string;
  private savingOwn = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(initialMaterialName?: string) {
    this.profile = getMachineProfile();
    const matched = initialMaterialName
        ? this.profile.materials.find(m => m.name.toLowerCase() == initialMaterialName.trim().toLowerCase())
        : undefined;
    this.selectedMaterialId = matched?.id ?? this.profile.materials[0]?.id ?? '';

    const body = panel('', bodyClass, [
      this.limitsEl,
      this.materialsEl,
      this.matHeaderEl,
      this.tableWrapEl,
      this.footerActionsEl,
    ]);

    const onProfile = () => {
      if (this.savingOwn) return;
      this.profile = getMachineProfile();
      if (!this.profile.materials.some(m => m.id == this.selectedMaterialId)) {
        this.selectedMaterialId = this.profile.materials[0]?.id ?? '';
      }
      this.render();
    };
    const onModal = (e: { unitsChanged(): boolean }) => {
      if (e.unitsChanged()) this.render();
    };
    const onStatus = (e: { nameChanged(): boolean }) => {
      if (e.nameChanged()) this.render();
    };
    machineProfileChannel.register(onProfile, 'cam-machine-dialog');
    modalChannel.register(onModal, 'cam-machine-dialog');
    statusReportChannel.register(onStatus, 'cam-machine-dialog');

    this.shell = new DialogShell({
      id: 'cam-machine-dialog',
      title: 'Machine \u2014 Feeds & Speeds',
      size: 'large',
      contentCss: dialogBoxClass,
      body,
      actions: [dialogButton('cam-machine-close', 'Close', () => this.shell.close())],
      onClosed: () => {
        this.flushSave();
        machineProfileChannel.unregister(onProfile);
        modalChannel.unregister(onModal);
        statusReportChannel.unregister(onStatus);
      },
    });
    this.render();
  }

  private currentMaterial(): MaterialPreset | undefined {
    return this.profile.materials.find(m => m.id == this.selectedMaterialId) ?? this.profile.materials[0];
  }

  private clearSaveTimer() {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  private scheduleSave() {
    this.clearSaveTimer();
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.persistNow();
    }, 250);
  }

  private flushSave() {
    this.clearSaveTimer();
    void this.persistNow();
  }

  private async persistNow() {
    if (machineLocked()) return;
    this.savingOwn = true;
    try {
      await saveMachineProfile(this.profile);
    } finally {
      this.savingOwn = false;
    }
  }

  private render() {
    const locked = machineLocked();
    this.renderLimits(locked);
    this.renderMaterials(locked);
    this.renderMaterialHeader(locked);
    this.renderCutsTable(locked);
    this.renderFooterActions(locked);
  }

  private renderLimits(locked: boolean) {
    const numField = (
        id: string,
        label: string,
        value: string,
        onCommit: (v: number) => void,
    ) => {
      const inp = document.createElement('input');
      inp.id = id;
      inp.type = 'number';
      inp.step = 'any';
      inp.min = '1';
      inp.className = limitInputClass.name;
      inp.value = value;
      inp.disabled = locked;
      const apply = (flush: boolean) => {
        const x = Number(inp.value);
        if (!Number.isFinite(x) || x <= 0) return;
        onCommit(x);
        if (flush) this.flushSave();
        else this.scheduleSave();
      };
      inp.oninput = () => apply(false);
      inp.onchange = () => apply(true);
      inp.onblur = () => apply(true);
      return panel('', limitFieldClass, [panel('', limitLabelClass, label), inp]);
    };

    this.limitsEl.replaceChildren(
      numField('cam-machine-min-rpm', 'Min RPM', String(this.profile.minRpm ?? 300), v => {
        this.profile.minRpm = Math.round(v);
      }),
      numField('cam-machine-max-rpm', 'Max RPM', String(this.profile.maxRpm ?? 8000), v => {
        this.profile.maxRpm = Math.round(v);
      }),
      numField('cam-machine-max-feed', `Max feed (${feedUnit()})`, fmtFeed(this.profile.maxFeedMmPerMin ?? 2500), v => {
        this.profile.maxFeedMmPerMin = Math.round(currentToMm(v));
      }),
    );
  }

  private renderMaterials(locked: boolean) {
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
        this.flushSave();
        this.selectedMaterialId = m.id;
        this.render();
      };
      pills.push(pill);
    }

    const addSelect = document.createElement('select');
    addSelect.id = 'cam-machine-add-material';
    addSelect.className = addMatSelectClass.name;
    addSelect.disabled = locked;
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '+ Add material\u2026';
    addSelect.appendChild(placeholder);

    const existingNames = new Set(this.profile.materials.map(m => m.name.toLowerCase()));
    for (const tmpl of MATERIAL_TEMPLATES) {
      if (existingNames.has(tmpl.name.toLowerCase())) continue;
      const opt = document.createElement('option');
      opt.value = tmpl.id;
      opt.textContent = tmpl.name;
      addSelect.appendChild(opt);
    }
    const customOpt = document.createElement('option');
    customOpt.value = '__custom__';
    customOpt.textContent = 'Custom material';
    addSelect.appendChild(customOpt);

    addSelect.onchange = () => {
      const val = addSelect.value;
      addSelect.value = '';
      if (!val || machineLocked()) return;
      let created: MaterialPreset;
      if (val == '__custom__') {
        const count = this.profile.materials.length + 1;
        created = buildMaterialFromTemplate(
            {name: `Material ${count}`, rpmScale: 1, feedScale: 1, stepdownScale: 1},
            this.profile.materials,
            this.profile,
        );
      } else {
        const tmpl = MATERIAL_TEMPLATES.find(t => t.id == val);
        if (!tmpl) return;
        created = buildMaterialFromTemplate(tmpl, this.profile.materials, this.profile);
      }
      this.profile.materials.push(created);
      this.selectedMaterialId = created.id;
      this.render();
      this.flushSave();
    };

    this.materialsEl.replaceChildren(...pills, addSelect);
  }

  private renderMaterialHeader(locked: boolean) {
    const mat = this.currentMaterial();
    if (!mat) {
      this.matHeaderEl.replaceChildren();
      return;
    }
    const nameInput = document.createElement('input');
    nameInput.id = 'cam-machine-material-name';
    nameInput.type = 'text';
    nameInput.className = matNameInputClass.name;
    nameInput.value = mat.name;
    nameInput.placeholder = 'Material name';
    nameInput.disabled = locked;
    nameInput.oninput = () => {
      const v = nameInput.value.trim();
      if (v) {
        mat.name = v;
        const pill = this.materialsEl.querySelector(`button[data-material-id="${mat.id}"]`);
        if (pill) pill.textContent = v;
        this.scheduleSave();
      }
    };
    nameInput.onchange = () => this.flushSave();
    nameInput.onblur = () => this.flushSave();

    const delBtn = button('cam-machine-delete-material', 'Delete material', 'Delete this material', () => {
      if (machineLocked() || this.profile.materials.length <= 1) return;
      const idx = this.profile.materials.findIndex(m => m.id == mat.id);
      if (idx < 0) return;
      this.profile.materials.splice(idx, 1);
      this.selectedMaterialId = this.profile.materials[Math.max(0, idx - 1)].id;
      this.render();
      this.flushSave();
    }, '', dangerBtnClass);
    delBtn.disabled = locked || this.profile.materials.length <= 1;

    this.matHeaderEl.replaceChildren(
      panel('', matHeaderLabelClass, 'Material'),
      nameInput,
      delBtn,
    );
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
    for (const col of [
      'Tool', `\u00d8 (${lu})`, 'FL', 'Cutter', 'RPM', `Feed (${fu})`, `Plunge`, `Stepdown (${lu})`, 'Stepover %', '',
    ]) {
      const th = document.createElement('th');
      th.textContent = col;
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
      td.textContent = 'No reference cuts yet \u2014 click "+ Add cut" below.';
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

    const tdWrap = (el: HTMLElement) => {
      const td = document.createElement('td');
      td.appendChild(el);
      return td;
    };

    // Category select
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
      cut.category = catSel.value as ReferenceToolCategory;
      this.flushSave();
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
      cut.cutterMaterial = cmatSel.value;
      this.flushSave();
    };

    const numCell = (field: string, value: string, min: number, max: number, onCommit: (v: number) => void, narrow = false) => {
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.step = 'any';
      inp.min = String(min);
      inp.max = String(max);
      inp.className = narrow ? `${cellInputClass.name} ${cellNarrowClass.name}` : cellInputClass.name;
      inp.dataset.field = field;
      inp.value = value;
      inp.disabled = locked;
      const apply = (flush: boolean) => {
        const x = Number(inp.value);
        if (!Number.isFinite(x) || x < min || x > max) return;
        onCommit(x);
        if (flush) this.flushSave();
        else this.scheduleSave();
      };
      inp.oninput = () => apply(false);
      inp.onchange = () => apply(true);
      inp.onblur = () => apply(true);
      return tdWrap(inp);
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = rowDelBtnClass.name;
    delBtn.textContent = '\u00d7';
    delBtn.title = 'Remove reference cut';
    delBtn.disabled = locked;
    delBtn.onclick = () => {
      if (machineLocked()) return;
      mat.cuts.splice(rowIdx, 1);
      this.renderCutsTable(machineLocked());
      this.flushSave();
    };

    tr.append(
      tdWrap(catSel),
      numCell('diameter', fmtLength(cut.diameterMm), 0.01, 500, v => { cut.diameterMm = currentToMm(v); }),
      numCell('flutes', String(cut.flutes), 1, 32, v => { cut.flutes = Math.max(1, Math.round(v)); }, true),
      tdWrap(cmatSel),
      numCell('rpm', String(Math.round(cut.spindleRpm)), 50, 100000, v => { cut.spindleRpm = Math.round(v); }),
      numCell('feed', fmtFeed(cut.feedMmPerMin), 1, 50000, v => { cut.feedMmPerMin = Math.round(currentToMm(v)); }),
      numCell('plunge', fmtFeed(cut.plungeFeedMmPerMin), 1, 50000, v => { cut.plungeFeedMmPerMin = Math.round(currentToMm(v)); }),
      numCell('stepdown', fmtLength(cut.stepdownMm), 0.01, 500, v => { cut.stepdownMm = currentToMm(v); }),
      numCell('stepover', String(Math.round(cut.stepoverPct)), 1, 100, v => { cut.stepoverPct = Math.round(v); }, true),
      tdWrap(delBtn),
    );
    return tr;
  }

  private renderFooterActions(locked: boolean) {
    const mat = this.currentMaterial();
    const addCutBtn = button('cam-machine-add-cut', '+ Add cut', 'Add a reference cut row to this material', () => {
      if (machineLocked() || !mat) return;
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
      this.renderCutsTable(machineLocked());
      this.flushSave();
    }, '', addCutBtnClass);
    addCutBtn.disabled = locked || !mat;

    const resetBtn = button('cam-machine-reset', 'Reset defaults', 'Restore built-in starter materials and reference cuts', async () => {
      if (machineLocked()) return;
      this.clearSaveTimer();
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

    const hint = panel('', footerHintClass,
        'Other tool diameters and flute counts interpolate automatically from these reference cuts.');
    this.footerActionsEl.replaceChildren(addCutBtn, hint, resetBtn);
  }
}

/** Opens the Machine Feeds & Speeds dialog (`#cam-machine-dialog`, [U91], [R270]). */
export function openMachineDialog(initialMaterialName?: string): void {
  new MachineDialog(initialMaterialName);
}

// ---- Styles

const dialogBoxClass = cssClass("camMachineDialogBox", css`
  width: min(96vw, 940px);
  max-height: calc(100vh - 24px);
`)

const bodyClass = cssClass("camMachineBody", css`
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  max-height: calc(100vh - 150px);
`)

const limitsBarClass = cssClass("camMachineLimitsBar", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px;
  padding: 8px 10px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
`)

const limitFieldClass = cssClass("camMachineLimitField", css`
  display: flex;
  align-items: center;
  gap: 6px;
`)

const limitLabelClass = cssClass("camMachineLimitLabel", css`
  font-size: var(--text-small);
  color: var(--muted);
  white-space: nowrap;
`)

const limitInputClass = cssClass("camMachineLimitInput", css`
  width: 82px;
  height: 1.9em;
  padding: 0 7px;
  background: var(--menu-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  font-size: var(--text-small);
  font-variant-numeric: tabular-nums;
  box-sizing: border-box;
`)

const materialsBarClass = cssClass("camMachineMaterialsBar", css`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
`)

const matPillClass = cssClass("camMachineMatPill", css`
  height: 30px;
  padding: 0 12px;
  border-radius: 15px;
  border: 1px solid var(--card-border);
  background: var(--menu-bg);
  color: var(--text);
  font-size: var(--text-small);
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
`)

const matPillActiveClass = cssClass("camMachineMatPillActive", css`
  background: #2f74d0;
  border-color: #2f74d0;
  color: white;
`)

const addMatSelectClass = cssClass("camMachineAddMatSelect", css`
  height: 30px;
  padding: 0 8px;
  border-radius: 15px;
  border: 1px dashed var(--card-border);
  background: var(--card-bg);
  color: var(--text);
  font-size: var(--text-small);
  cursor: pointer;
`)

const matHeaderClass = cssClass("camMachineMatHeader", css`
  display: flex;
  align-items: center;
  gap: 8px;
`)

const matHeaderLabelClass = cssClass("camMachineMatHeaderLabel", css`
  font-size: var(--text-small);
  color: var(--muted);
  white-space: nowrap;
`)

const matNameInputClass = cssClass("camMachineMatNameInput", css`
  flex: 1;
  min-width: 140px;
  max-width: 280px;
  height: 2em;
  padding: 0 8px;
  background: var(--menu-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  font-size: var(--text-small);
  font-weight: 600;
  box-sizing: border-box;
`)

const dangerBtnClass = cssClass("camMachineDangerBtn", css`
  width: auto;
  height: 2em;
  padding: 0 12px;
  font-size: var(--text-small);
  background-color: #b53434;
  color: white;
  white-space: nowrap;
  margin-left: auto;
`)

const tableWrapClass = cssClass("camMachineTableWrap", css`
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: 6px;
`)

const cutsTableClass = cssClass("camMachineCutsTable", css`
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-small);
`)

cssClass("camMachineCutsTable th", css`
  position: sticky;
  top: 0;
  background: var(--menu-bg);
  color: var(--muted);
  font-weight: 600;
  font-size: 0.85em;
  text-align: left;
  padding: 7px 6px;
  border-bottom: 1px solid var(--card-border);
  white-space: nowrap;
`)

cssClass("camMachineCutsTable td", css`
  padding: 4px 5px;
  border-bottom: 1px solid var(--row-sep);
  vertical-align: middle;
`)

const emptyRowClass = cssClass("camMachineEmptyRow", css`
  padding: 16px 10px;
  color: var(--muted);
  text-align: center;
`)

const cellSelectClass = cssClass("camMachineCellSelect", css`
  height: 1.9em;
  padding: 0 5px;
  background: var(--menu-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  font-size: inherit;
  box-sizing: border-box;
`)

const cellInputClass = cssClass("camMachineCellInput", css`
  width: 68px;
  height: 1.9em;
  padding: 0 6px;
  background: var(--menu-bg);
  color: var(--text);
  border: 1px solid var(--card-border);
  border-radius: 4px;
  font-size: inherit;
  font-variant-numeric: tabular-nums;
  box-sizing: border-box;
`)

const cellNarrowClass = cssClass("camMachineCellNarrow", css`
  width: 48px;
`)

const rowDelBtnClass = cssClass("camMachineRowDelBtn", css`
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--muted);
  font-size: 1.15em;
  line-height: 1;
  cursor: pointer;
`)

cssClass("camMachineRowDelBtn:hover:not(:disabled)", css`
  background: rgba(181, 52, 52, 0.25);
  color: #f87171;
`)

const tableActionsClass = cssClass("camMachineTableActions", css`
  display: flex;
  align-items: center;
  gap: 10px;
`)

const addCutBtnClass = cssClass("camMachineAddCutBtn", css`
  width: auto;
  height: 2em;
  padding: 0 12px;
  font-size: var(--text-small);
  background-color: #2f74d0;
  color: white;
  white-space: nowrap;
  flex-shrink: 0;
`)

const resetBtnClass = cssClass("camMachineResetBtn", css`
  width: auto;
  height: 2em;
  padding: 0 12px;
  font-size: var(--text-small);
  white-space: nowrap;
  flex-shrink: 0;
  margin-left: auto;
`)

const footerHintClass = cssClass("camMachineFooterHint", css`
  font-size: 0.85em;
  color: var(--muted);
  text-align: left;
  flex: 1;
`)
