import {
  alertBanner,
  badge,
  numFieldButton,
  popupMenu,
  sectionLabel,
  segmentedControl,
  selectField,
} from './controls';
import {btnOnClass, css, cssClass, registerClasses} from './commonStyles';
import {NumpadType} from './numpad';
import {closeModal, getActiveModal} from '../dialog/modaldlg';
import * as feedback from './feedback';

describe('[P11] [P10] Unified UI primitives (src/ui/controls.ts)', () => {
  let beepSpy: jest.SpyInstance;

  beforeEach(() => {
    beepSpy = jest.spyOn(feedback, 'beep').mockImplementation(() => {});
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  });

  afterEach(() => {
    while (getActiveModal()) {
      closeModal('');
    }
    document.body.innerHTML = '';
    jest.restoreAllMocks();
  });

  describe('numFieldButton', () => {
    test('[P10] [P11] inline variant renders value, calls beep(), opens Numpad and commits', () => {
      const onCommit = jest.fn();
      const extra = cssClass('testNumExtra', css`min-width: 80px;`);
      const btn = numFieldButton({
        id: 'feed-val',
        title: 'Edit feed rate',
        valueText: '450 mm/min',
        getNumpadValue: () => '450',
        onCommit,
        align: 'right',
        css: extra,
      });
      document.body.appendChild(btn);

      expect(btn.tagName).toBe('BUTTON');
      expect(btn.type).toBe('button');
      expect(btn.id).toBe('feed-val');
      expect(btn.title).toBe('Edit feed rate');
      expect(btn.textContent).toBe('450 mm/min');
      expect(btn.classList.contains('numFieldInline')).toBe(true);
      expect(btn.classList.contains('numFieldAlignRight')).toBe(true);
      expect(btn.classList.contains('testNumExtra')).toBe(true);

      btn.click();
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(getActiveModal()).not.toBeNull();
      expect(document.getElementById('numDisplay')!.textContent).toBe('450');

      const setBtn = [...document.querySelectorAll('#numWrap button')].find(b => b.textContent == 'Set') as HTMLButtonElement;
      setBtn.click();
      expect(onCommit).toHaveBeenCalledWith('450');
      expect(getActiveModal()).toBeNull();
    });

    test('[P10] [P11] inline variant with label renders muted label left and bold tabular value right', () => {
      const onCommit = jest.fn();
      const btn = numFieldButton({
        id: 'tool-dia',
        label: 'Diameter',
        valueText: '6.35',
        getNumpadValue: () => '6.35',
        onCommit,
      });
      document.body.appendChild(btn);

      expect(btn.title).toBe('Diameter');
      expect(btn.classList.contains('numFieldInline')).toBe(true);
      expect(btn.classList.contains('numFieldInlineLabelled')).toBe(true);
      expect(btn.querySelector('.numFieldInlineLabel')!.textContent).toBe('Diameter');
      expect(btn.querySelector('.numFieldInlineValue')!.textContent).toBe('6.35');

      btn.click();
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(getActiveModal()).not.toBeNull();
      const setBtn = [...document.querySelectorAll('#numWrap button')].find(b => b.textContent == 'Set') as HTMLButtonElement;
      setBtn.click();
      expect(onCommit).toHaveBeenCalledWith('6.35');
    });

    test('[P10] [P11] tile variant renders stacked uppercase label and tabular value and respects INTEGER type', () => {
      const onCommit = jest.fn();
      const btn = numFieldButton({
        id: 'stock-x',
        label: 'Length (X)',
        valueText: '120 mm',
        getNumpadValue: () => '120.7',
        onCommit,
        type: NumpadType.INTEGER,
        variant: 'tile',
      });
      document.body.appendChild(btn);

      expect(btn.classList.contains('numFieldTile')).toBe(true);
      expect(btn.title).toBe('Length (X)');
      expect(btn.querySelector('.numFieldTileLabel')!.textContent).toBe('Length (X)');
      expect(btn.querySelector('.numFieldTileValue')!.textContent).toBe('120 mm');

      btn.click();
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(getActiveModal()).not.toBeNull();
      const setBtn = [...document.querySelectorAll('#numWrap button')].find(b => b.textContent == 'Set') as HTMLButtonElement;
      setBtn.click();
      expect(onCommit).toHaveBeenCalledWith('121');
    });

    test('onBeforeOpen guard blocks Numpad when returning false; disabled button ignores click', () => {
      const guard = jest.fn(() => false);
      const btn = numFieldButton({
        valueText: '10',
        getNumpadValue: () => '10',
        onCommit: jest.fn(),
        onBeforeOpen: guard,
      });
      document.body.appendChild(btn);

      btn.click();
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(getActiveModal()).toBeNull();

      const disabledBtn = numFieldButton({
        valueText: '10',
        getNumpadValue: () => '10',
        onCommit: jest.fn(),
        disabled: true,
      });
      document.body.appendChild(disabledBtn);
      disabledBtn.click();
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(getActiveModal()).toBeNull();
    });
  });

  describe('segmentedControl', () => {
    test('[P11] track variant sets columns, btnOn + aria-pressed, calls beep() and onSelect', () => {
      const onSelect = jest.fn();
      const ctrl = segmentedControl({
        id: 'mode-seg',
        ariaLabel: 'Stock mode',
        options: [
          {value: 'auto', label: 'Auto', id: 'seg-auto', title: 'Auto size', dataset: {mode: 'a'}},
          {value: 'fixed', label: 'Fixed', id: 'seg-fixed', title: 'Fixed size'},
        ],
        value: 'auto',
        onSelect,
      });
      document.body.appendChild(ctrl);

      expect(ctrl.id).toBe('mode-seg');
      expect(ctrl.getAttribute('role')).toBe('group');
      expect(ctrl.getAttribute('aria-label')).toBe('Stock mode');
      expect(ctrl.classList.contains('segTrack')).toBe(true);
      expect(ctrl.style.gridTemplateColumns).toBe('repeat(2, minmax(0, 1fr))');

      const autoBtn = ctrl.querySelector('#seg-auto') as HTMLButtonElement;
      const fixedBtn = ctrl.querySelector('#seg-fixed') as HTMLButtonElement;
      expect(autoBtn.classList.contains(btnOnClass.name)).toBe(true);
      expect(autoBtn.getAttribute('aria-pressed')).toBe('true');
      expect(autoBtn.dataset.mode).toBe('a');
      expect(fixedBtn.classList.contains(btnOnClass.name)).toBe(false);
      expect(fixedBtn.getAttribute('aria-pressed')).toBe('false');

      fixedBtn.click();
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith('fixed');
    });

    test('[P11] pills variant renders pill row and respects per-option disabled', () => {
      const onSelect = jest.fn();
      const ctrl = segmentedControl({
        variant: 'pills',
        options: [
          {value: 'alu', label: 'Aluminum'},
          {value: 'steel', label: 'Steel', disabled: true},
        ],
        value: 'alu',
        onSelect,
      });
      document.body.appendChild(ctrl);

      expect(ctrl.classList.contains('segPills')).toBe(true);
      const btns = [...ctrl.querySelectorAll('button')];
      expect(btns[0].classList.contains('segPillBtn')).toBe(true);
      expect(btns[0].classList.contains(btnOnClass.name)).toBe(true);
      expect(btns[1].disabled).toBe(true);
      btns[1].click();
      expect(onSelect).not.toHaveBeenCalled();
    });

    test('[P11] tiles variant renders SVG icons (fragment and full <svg>) and honors custom columns', () => {
      const onSelect = jest.fn();
      const ctrl = segmentedControl({
        variant: 'tiles',
        columns: 4,
        options: [
          {value: 'box', label: 'Box', iconSvg: '<rect x="6" y="6" width="32" height="24"/>'},
          {value: 'cyl', label: 'Cylinder', iconSvg: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>'},
        ],
        value: 'cyl',
        onSelect,
      });
      document.body.appendChild(ctrl);

      expect(ctrl.classList.contains('segTiles')).toBe(true);
      expect(ctrl.style.gridTemplateColumns).toBe('repeat(4, minmax(0, 1fr))');
      const btns = [...ctrl.querySelectorAll('button')];
      expect(btns[0].querySelector('svg rect')).not.toBeNull();
      expect(btns[1].querySelector('svg circle')).not.toBeNull();
      expect(btns[1].classList.contains(btnOnClass.name)).toBe(true);
      expect(btns[1].getAttribute('aria-pressed')).toBe('true');

      btns[0].click();
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith('box');
    });
  });

  describe('popupMenu', () => {
    test('[P11] opens/closes via trigger, runs onOpen, invokes items with beep(), supports dividers/danger/hidden', () => {
      const onEdit = jest.fn();
      const onDelete = jest.fn();
      const onOpen = jest.fn();
      const handle = popupMenu({
        id: 'actions-anchor',
        triggerId: 'actions-trigger',
        triggerLabel: 'Actions',
        triggerTitle: 'More actions',
        caret: true,
        align: 'right',
        menuId: 'actions-menu',
        onOpen,
        items: [
          {id: 'item-edit', label: 'Edit', onClick: onEdit},
          {id: 'item-hidden', label: 'Hidden', hidden: true, onClick: jest.fn()},
          {id: 'item-del', label: 'Delete', dividerBefore: true, danger: true, onClick: onDelete},
        ],
      });
      document.body.appendChild(handle.element);

      expect(handle.element.id).toBe('actions-anchor');
      expect(handle.trigger.id).toBe('actions-trigger');
      expect(handle.trigger.getAttribute('aria-haspopup')).toBe('menu');
      expect(handle.trigger.getAttribute('aria-expanded')).toBe('false');
      expect(handle.trigger.getAttribute('aria-controls')).toBe('actions-menu');
      expect(handle.trigger.querySelector('.popupMenuCaret')!.textContent).toBe('\u25BE');
      expect(handle.menu.id).toBe('actions-menu');
      expect(handle.menu.getAttribute('role')).toBe('menu');
      expect(handle.menu.classList.contains('popupMenuRight')).toBe(true);
      expect(handle.menu.hidden).toBe(true);
      expect(handle.isOpen()).toBe(false);

      const items = [...handle.menu.querySelectorAll('[role="menuitem"]')];
      expect(items.map(i => i.id)).toEqual(['item-edit', 'item-del']);
      expect(items[1].classList.contains('popupMenuItemDivider')).toBe(true);
      expect(items[1].classList.contains('popupMenuItemDanger')).toBe(true);

      // Open via trigger click
      handle.trigger.click();
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(handle.isOpen()).toBe(true);
      expect(handle.menu.hidden).toBe(false);
      expect(handle.trigger.getAttribute('aria-expanded')).toBe('true');

      // Click menu item: calls beep(), closes menu, runs onClick
      (items[1] as HTMLButtonElement).click();
      expect(beepSpy).toHaveBeenCalledTimes(2);
      expect(onDelete).toHaveBeenCalledTimes(1);
      expect(handle.isOpen()).toBe(false);
      expect(handle.menu.hidden).toBe(true);
      expect(handle.trigger.getAttribute('aria-expanded')).toBe('false');
    });

    test('[P11] dismisses on Escape, outside click, focusout, and setDisabled(true)', () => {
      const outsideBtn = document.createElement('button');
      outsideBtn.textContent = 'Outside';
      document.body.appendChild(outsideBtn);

      const handle = popupMenu({
        triggerLabel: 'Menu',
        items: [{label: 'One', onClick: jest.fn()}],
      });
      document.body.appendChild(handle.element);

      // Escape closes and returns focus to trigger
      handle.open();
      expect(handle.isOpen()).toBe(true);
      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
      expect(handle.isOpen()).toBe(false);
      expect(document.activeElement).toBe(handle.trigger);

      // Outside click closes
      handle.open();
      outsideBtn.click();
      expect(handle.isOpen()).toBe(false);

      // focusout to outside element closes
      handle.open();
      handle.element.dispatchEvent(new FocusEvent('focusout', {relatedTarget: outsideBtn}));
      expect(handle.isOpen()).toBe(false);

      // setDisabled(true) closes and blocks open
      handle.open();
      handle.setDisabled(true);
      expect(handle.isOpen()).toBe(false);
      expect(handle.trigger.disabled).toBe(true);
      handle.open();
      expect(handle.isOpen()).toBe(false);
    });
  });

  describe('selectField, sectionLabel, badge, alertBanner', () => {
    test('[P11] selectField populates options, selects initial value, calls onChange + beep()', () => {
      const onChange = jest.fn();
      const sel = selectField({
        id: 'mat-select',
        title: 'Material',
        ariaLabel: 'Workpiece material',
        options: [
          {value: 'alu', label: '6061 Aluminum'},
          {value: 'brass', label: '360 Brass'},
        ],
        value: 'brass',
        onChange,
      });
      document.body.appendChild(sel);

      expect(sel.id).toBe('mat-select');
      expect(sel.classList.contains('selectField')).toBe(true);
      expect(sel.getAttribute('aria-label')).toBe('Workpiece material');
      expect(sel.value).toBe('brass');
      expect(sel.options).toHaveLength(2);

      sel.value = 'alu';
      sel.dispatchEvent(new Event('change'));
      expect(beepSpy).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith('alu');

      const grouped = selectField({
        id: 'grouped-select',
        options: [
          {value: '', label: 'None'},
          {label: 'Group A', options: [{value: 'a1', label: 'A1'}]},
        ],
        value: 'a1',
        onChange: jest.fn(),
      });
      expect(grouped.querySelectorAll('optgroup')).toHaveLength(1);
      expect(grouped.querySelector('optgroup')!.label).toBe('Group A');
      expect(grouped.value).toBe('a1');
    });

    test('[P11] sectionLabel, badge, and alertBanner render safe text with semantic tone classes', () => {
      const lbl = sectionLabel('Geometry <1>', 'sec-geom');
      expect(lbl.id).toBe('sec-geom');
      expect(lbl.classList.contains('sectionLabel')).toBe(true);
      expect(lbl.textContent).toBe('Geometry <1>');
      expect(lbl.innerHTML).not.toContain('<1>');

      const bNeutral = badge('Default');
      expect(bNeutral.classList.contains('uiBadge')).toBe(true);
      expect(bNeutral.classList.contains('uiBadgeNeutral')).toBe(true);

      const bAccent = badge('120 × 60 mm', 'accent', 'sz-badge');
      expect(bAccent.id).toBe('sz-badge');
      expect(bAccent.classList.contains('uiBadgeAccent')).toBe(true);
      expect(badge('OK', 'info').classList.contains('uiBadgeInfo')).toBe(true);
      expect(badge('Warn', 'warning').classList.contains('uiBadgeWarning')).toBe(true);
      expect(badge('Err', 'danger').classList.contains('uiBadgeDanger')).toBe(true);

      const info = alertBanner('Info note', 'info', 'b-info');
      expect(info.id).toBe('b-info');
      expect(info.getAttribute('role')).toBe('status');
      expect(info.classList.contains('alertBannerInfo')).toBe(true);

      const warn = alertBanner('Check clearance', 'warning');
      expect(warn.getAttribute('role')).toBe('status');
      expect(warn.classList.contains('alertBannerWarning')).toBe(true);

      const err = alertBanner('Collision detected', 'danger');
      expect(err.getAttribute('role')).toBe('alert');
      expect(err.classList.contains('alertBannerDanger')).toBe(true);
    });

    test('[P11] registers token-based rules and overrides .btnOn ring on segmented controls', () => {
      registerClasses();
      const text = document.getElementById('touchnc-styles')!.textContent!;
      expect(text).toContain('.numFieldInline {');
      expect(text).toContain('.numFieldInlineLabelled {');
      expect(text).toContain('.numFieldTile {');
      expect(text).toContain('.segTrackBtn.btnOn {');
      expect(text).toContain('.segPillBtn.btnOn {');
      expect(text).toContain('.segTileBtn.btnOn {');
      expect(text).toContain('.popupMenuList {');
      expect(text).toContain('.selectField {');
      expect(text).toContain('.sectionLabel {');
      expect(text).toContain('.uiBadge {');
      expect(text).toContain('.alertBanner {');
    });
  });
});
