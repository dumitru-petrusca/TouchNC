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
  autoComputeCut, buildMaterialFromTemplate, DefaultToolPreset, effectiveToolSet,
  MachineCuttingProfile, MATERIAL_TEMPLATES, MaterialPreset, nextCutId, REFERENCE_TOOL_CATEGORIES,
  ReferenceCut, ReferenceToolCategory, setReferenceCutCategory, setToolSetEntry, withToolCategory,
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
 * - Full-width borderless per-material tool table showing the 10-row machine-wide tool set
 *   (`effectiveToolSet`: `DEFAULT_TOOL_PRESETS` with the user's edits) live. On Auto rows the tool
 *   definition (`Tool`, `Ø`, `FL`, `Cutter`) is editable and shared by all materials, while the
 *   computed cells stay read-only physics; per-row `Override` / `Auto` toggle, followed by any
 *   custom overrides added via `+ Override` (removable with `×`). Editing any machine strip
 *   parameter or tool definition updates the Auto rows live while leaving overridden rows untouched.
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
    const onMachineParamChanged = () => {
      const l = feedsLocked();
      this.renderMachineStrip(l);
      this.renderCutsTable(l);
      void this.persistNow();
    };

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
        onMachineParamChanged();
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
        onMachineParamChanged();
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
        onMachineParamChanged();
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
        onMachineParamChanged();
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

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    const lu = lengthUnit();
    const fu = feedUnit();
    const cols: { label: string; cls?: CssClass }[] = [
      {label: 'Tool'},
      {label: `\u00d8 (${lu})`, cls: colNumHeadClass},
      {label: 'FL', cls: colNumHeadClass},
      {label: 'Cutter'},
      {label: `Feed (${fu})`, cls: colNumHeadClass},
      {label: 'Plunge %', cls: colNumHeadClass},
      {label: `Stepdown (${lu})`, cls: colNumHeadClass},
      {label: 'Stepover %', cls: colNumHeadClass},
      {label: 'RPM', cls: colNumHeadClass},
      {label: '', cls: cellActionTdClass},
    ];
    for (const col of cols) {
      const th = document.createElement('th');
      th.textContent = col.label;
      if (col.cls) th.className = col.cls.name;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    const matchedOverrides = new Set<ReferenceCut>();

    // 1. The 10 machine-wide tool set rows in order (live physics unless overridden by presetId)
    for (const preset of effectiveToolSet(this.profile)) {
      const override = mat.cuts.find(c => !matchedOverrides.has(c) && c.presetId == preset.id);
      if (override) {
        matchedOverrides.add(override);
        tbody.appendChild(this.renderCutRow(mat, override, locked, preset.id));
      } else {
        tbody.appendChild(this.renderAutoPresetRow(mat, preset, locked));
      }
    }

    // 2. Custom overrides (no matching presetId, including legacy saved cuts and `+ Override` rows)
    for (const cut of mat.cuts) {
      if (matchedOverrides.has(cut)) continue;
      tbody.appendChild(this.renderCutRow(mat, cut, locked));
    }

    table.appendChild(tbody);
    this.tableWrapEl.replaceChildren(table);
  }

  private renderAutoPresetRow(mat: MaterialPreset, preset: DefaultToolPreset, locked: boolean): HTMLTableRowElement {
    const autoCut = autoComputeCut(this.profile, mat.name, preset, preset.id);
    const tr = document.createElement('tr');
    tr.className = autoRowClass.name;
    tr.dataset.presetId = preset.id;
    tr.dataset.rowMode = 'auto';
    tr.dataset.category = autoCut.category;
    const isDrill = autoCut.category == 'drill';

    const tdWrap = (el: HTMLElement, cls?: CssClass) => {
      const td = document.createElement('td');
      if (cls) td.className = cls.name;
      td.appendChild(el);
      return td;
    };

    // The tool definition is the machine-wide tool set (shared by all materials): editing it keeps
    // the row Auto, saves, and redraws this row with live physics for the edited tool.
    const tool = {
      category: preset.category,
      diameterMm: preset.diameterMm,
      flutes: preset.flutes,
      cutterMaterial: preset.cutterMaterial,
    };
    const updateTool = (next: typeof tool) => {
      if (feedsLocked()) return;
      setToolSetEntry(this.profile, preset.id, next);
      const edited = effectiveToolSet(this.profile).find(p => p.id == preset.id) ?? preset;
      tr.replaceWith(this.renderAutoPresetRow(mat, edited, feedsLocked()));
      void this.persistNow();
    };
    const toolSetHint = ' \u2014 machine-wide tool, all materials';

    const catSel = selectField({
      title: `Tool category${toolSetHint}`,
      options: REFERENCE_TOOL_CATEGORIES.map(opt => ({value: opt.value, label: opt.label})),
      value: tool.category,
      disabled: locked,
      css: cellSelectClass,
      onChange: val => updateTool(withToolCategory(tool, val as ReferenceToolCategory)),
    });
    catSel.dataset.field = 'category';

    const cmatSel = selectField({
      title: `Cutter material${toolSetHint}`,
      options: TOOL_MATERIAL_OPTIONS.map(m => ({value: m, label: m})),
      value: tool.cutterMaterial,
      disabled: locked,
      css: cellSelectClass,
      onChange: val => updateTool({...tool, cutterMaterial: val}),
    });
    cmatSel.dataset.field = 'cutterMaterial';

    const toolNumCell = (
      field: string,
      title: string,
      valueText: string,
      type: NumpadType,
      min: number,
      max: number,
      apply: (v: number) => typeof tool,
    ) => {
      const b = numFieldButton({
        title: `${title}${toolSetHint}`,
        valueText,
        getNumpadValue: () => valueText,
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
          updateTool(apply(x));
        },
      });
      b.dataset.field = field;
      return tdWrap(b, cellNumTdClass);
    };

    const autoNumCell = (field: string, title: string, valueText: string, prefix?: string) => {
      const b = numFieldButton({
        title,
        valueText,
        getNumpadValue: () => '',
        onCommit: () => {},
        variant: 'inline',
        align: 'right',
        disabled: true,
        css: cellNumBtnClass.plus(cellAutoNumBtnClass),
        onBeforeOpen: () => false,
      });
      if (prefix) {
        const text = document.createElement('span');
        text.append(element('span', '', cellPrefixClass, prefix), ` ${valueText}`);
        b.replaceChildren(text);
      }
      b.dataset.field = field;
      return tdWrap(b, cellNumTdClass);
    };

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

    const overrideBtn = document.createElement('button');
    overrideBtn.type = 'button';
    overrideBtn.className = rowOverrideBtnClass.name;
    overrideBtn.dataset.action = 'override';
    overrideBtn.textContent = 'Override';
    overrideBtn.title = 'Override auto-calculated values';
    overrideBtn.disabled = locked;
    overrideBtn.onclick = () => {
      if (feedsLocked()) return;
      beep();
      const snapshot: ReferenceCut = {
        ...autoCut,
        id: nextCutId(mat.cuts.map(c => c.id)),
        presetId: preset.id,
      };
      mat.cuts.push(snapshot);
      this.renderCutsTable(feedsLocked());
      void this.persistNow();
    };

    tr.append(
      tdWrap(catSel),
      toolNumCell('diameter', `Diameter (${lengthUnit()})`, fmtLength(tool.diameterMm), NumpadType.FLOAT, 0.01, 500, v =>
        ({...tool, diameterMm: currentToMm(v)})),
      toolNumCell('flutes', 'Flutes', String(tool.flutes), NumpadType.INTEGER, 1, 32, v =>
        ({...tool, flutes: Math.max(1, Math.round(v))})),
      tdWrap(cmatSel),
      autoNumCell('feed', `${isDrill ? 'Z feed' : 'Feed'} (${feedUnit()})`, fmtFeed(autoCut.feedMmPerMin)),
      isDrill
        ? unusedCell('plungePct')
        : autoNumCell('plungePct', 'Plunge (% of feed)', String(Math.round(autoCut.plungePct))),
      isDrill
        ? autoNumCell('stepdown', `Peck depth (${lengthUnit()})`, fmtLength(autoCut.stepdownMm), 'Peck')
        : autoNumCell('stepdown', `Stepdown (${lengthUnit()})`, fmtLength(autoCut.stepdownMm)),
      isDrill
        ? unusedCell('stepover')
        : autoNumCell('stepover', 'Stepover (%)', String(Math.round(autoCut.stepoverPct))),
      autoNumCell('rpm', 'Spindle RPM', String(Math.round(autoCut.spindleRpm))),
      tdWrap(overrideBtn, cellActionTdClass),
    );
    return tr;
  }

  private renderCutRow(
    mat: MaterialPreset,
    cut: ReferenceCut,
    locked: boolean,
    presetId?: string,
  ): HTMLTableRowElement {
    const tr = document.createElement('tr');
    tr.dataset.cutId = cut.id;
    if (presetId) {
      tr.dataset.presetId = presetId;
      tr.dataset.rowMode = 'override';
    } else {
      tr.dataset.rowMode = 'custom';
    }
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
        tr.replaceWith(this.renderCutRow(mat, cut, feedsLocked(), presetId));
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

    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    if (presetId) {
      actionBtn.className = rowAutoBtnClass.name;
      actionBtn.dataset.action = 'revert';
      actionBtn.textContent = 'Auto';
      actionBtn.title = 'Revert to auto-calculated values';
    } else {
      actionBtn.className = rowDelBtnClass.name;
      actionBtn.dataset.action = 'remove-cut';
      actionBtn.textContent = '\u00d7';
      actionBtn.title = 'Remove override';
    }
    actionBtn.disabled = locked;
    actionBtn.onclick = () => {
      if (feedsLocked()) return;
      beep();
      const idx = mat.cuts.indexOf(cut);
      if (idx >= 0) mat.cuts.splice(idx, 1);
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
      tdWrap(actionBtn, cellActionTdClass),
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
  padding: 8px 8px;
  white-space: nowrap;
`)

const colNumHeadClass = cssClass("feedsColNumHead", css`
  text-align: right;
`)

cssClass("feedsCutsTable th.feedsColNumHead", css`
  text-align: right;
  padding-right: 14px;
`)

cssClass("feedsCutsTable td", css`
  padding: 4px 5px;
  vertical-align: middle;
`)

cssClass("feedsCutsTable tbody tr", css`
  border-bottom: 1px solid var(--row-sep);
`)

const autoRowClass = cssClass("feedsAutoRow", css`
  color: var(--muted);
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
  min-width: 68px;
  padding: 0 10px;
  font-size: inherit;
`)

const cellAutoNumBtnClass = cssClass("feedsCellAutoNumBtn", css`
  cursor: default;
`)

cssClass("feedsCellAutoNumBtn.numFieldInline:disabled", css`
  background: transparent;
  color: var(--muted);
  font-weight: 500;
  cursor: default;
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

const cellActionTdClass = cssClass("feedsCellActionTd", css`
  width: 88px;
  min-width: 88px;
  text-align: center;
  white-space: nowrap;
`)

const rowOverrideBtnClass = cssClass("feedsRowOverrideBtn", css`
  width: 84px;
  height: var(--ctrl-sm);
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--card-bg);
  color: var(--accent-text);
  font-size: 1.45rem;
  font-weight: 600;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
`)

cssClass("feedsRowOverrideBtn:hover:not(:disabled)", css`
  background: var(--accent-soft);
`)

cssClass("feedsRowOverrideBtn:disabled", css`
  background: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  cursor: not-allowed;
`)

const rowAutoBtnClass = cssClass("feedsRowAutoBtn", css`
  width: 84px;
  height: var(--ctrl-sm);
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: 1.45rem;
  font-weight: 600;
  cursor: pointer;
  touch-action: manipulation;
  white-space: nowrap;
`)

cssClass("feedsRowAutoBtn:hover:not(:disabled)", css`
  background: var(--accent);
  color: #ffffff;
`)

cssClass("feedsRowAutoBtn:disabled", css`
  background: var(--btn-disabled-bg);
  color: var(--btn-disabled-text);
  cursor: not-allowed;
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
