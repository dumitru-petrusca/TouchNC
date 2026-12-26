import {element, panel} from '../ui/ui';
import {css, cssClass} from '../ui/commonStyles';
import {DialogShell, dialogButton} from './dialogShell';
import {emptyStateClass, sectionTitleClass} from './dialogStyles';
import {
  FlightEvent,
  FlightEventKind,
  flightRecorder,
  FlightSnapshot,
  displayFlightText,
  formatFlightReport,
  formatSampleLine,
  formatTimeMs,
  formatTimeShort,
  lastZeroZWarning,
  latestProgramSample,
} from '../machine/flightRecorder';

function formatCoordsCompact(coords: number[] | undefined, withAxis = false): string {
  if (!coords || coords.length == 0) return '\u2014';
  const axes = ['X', 'Y', 'Z', 'A', 'B', 'C'];
  if (withAxis) {
    return coords.map((v, i) => `${axes[i] ?? `A${i}`} ${v.toFixed(2)}`).join('  ');
  }
  return coords.map(v => v.toFixed(2)).join(', ');
}

function formatOffset(mm: number): string {
  const clean = Math.abs(mm) < 0.0005 ? 0 : mm;
  const sign = clean > 0 ? '+' : '';
  return `${sign}${clean.toFixed(2)} mm`;
}

function eventKindClass(kind: FlightEventKind) {
  switch (kind) {
    case 'alarm':
    case 'error':
    case 'reset':
      return badgeDangerClass;
    case 'zero':
    case 'probe':
      return badgeWarnClass;
    case 'run':
    case 'tool':
    case 'params':
      return badgeAccentClass;
    default:
      return badgeMutedClass;
  }
}

function pillLabel(snap: FlightSnapshot): string {
  const text = displayFlightText(snap.reason);
  // a controller reset reads `Reset` on the pill; the trigger card shows the full label ([M93])
  const short = text.startsWith('Controller reset') ? 'Reset' : text;
  const reason = short.length > 24 ? `${short.slice(0, 23)}\u2026` : short;
  return `${reason} \u00b7 ${formatTimeShort(snap.t)}`;
}

/**
 * Crash Flight Recorder viewer ([U93], [R301]): lets the operator inspect live and frozen
 * incident snapshots (last zeroing commands, `$#` G54/TLO, tool offsets, events, and motion
 * trail) even when offline after an E-Stop, alarm, or reset.
 */
export class FlightLogDialog {
  private readonly tabsEl: HTMLElement;
  private readonly summaryEl: HTMLElement;
  private readonly toolsRowEl: HTMLElement;
  private readonly eventsEl: HTMLElement;
  private readonly telemetryEl: HTMLElement;
  private readonly footerInfoEl: HTMLElement;
  private readonly copyBtn: HTMLButtonElement;
  private readonly clearBtn: HTMLButtonElement;
  private selectedId: string;
  private copyTimer?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;

  constructor() {
    const snapshots = flightRecorder.getSnapshots();
    this.selectedId = snapshots.length > 0 ? snapshots[0].id : 'live';

    this.tabsEl = panel('flight-log-tabs', tabsRowClass);
    this.summaryEl = panel('flight-log-summary', summaryGridClass);
    this.toolsRowEl = panel('flight-log-tools', toolsStripClass);
    this.eventsEl = panel('flight-log-events', scrollBoxClass);
    this.telemetryEl = panel('flight-log-telemetry', scrollBoxClass);
    this.footerInfoEl = panel('flight-log-footer-info');

    const body = panel('flight-log-body', bodyClass, [
      this.tabsEl,
      this.summaryEl,
      this.toolsRowEl,
      panel('', splitGridClass, [
        panel('', sectionPanelClass, [
          panel('', sectionTitleClass.plus(panelTitleClass), 'Events'),
          this.eventsEl,
        ]),
        panel('', sectionPanelClass, [
          panel('', sectionTitleClass.plus(panelTitleClass), 'Motion Trail'),
          this.telemetryEl,
        ]),
      ]),
    ]);

    this.copyBtn = dialogButton('flight-log-copy', 'Copy report', () => this.copyReport(), 'primary', 'Copy diagnostic report to clipboard');
    this.clearBtn = dialogButton('flight-log-clear', 'Clear', () => this.clearAll(), 'normal', 'Clear flight log and frozen incidents');

    const shell = new DialogShell({
      title: 'Flight Log',
      body,
      footerInfo: this.footerInfoEl,
      actions: [
        this.copyBtn,
        this.clearBtn,
        dialogButton('flight-log-close', 'Close', () => shell.close()),
      ],
      size: 'large',
      id: 'flight-log-modal',
      contentId: 'flight-log-dialog',
      contentCss: dialogClass,
      onClosed: () => {
        this.unsubscribe?.();
        if (this.copyTimer) {
          clearTimeout(this.copyTimer);
          this.copyTimer = undefined;
        }
      },
    });

    this.unsubscribe = flightRecorder.subscribe(() => this.onRecorderUpdate());
    this.render();
  }

  private currentSnapshot(): FlightSnapshot {
    if (this.selectedId != 'live') {
      const found = flightRecorder.getSnapshots().find(s => s.id == this.selectedId);
      if (found) return found;
      this.selectedId = 'live';
    }
    return flightRecorder.getLiveSnapshot();
  }

  private onRecorderUpdate() {
    if (this.selectedId == 'live') {
      this.render();
    } else {
      this.renderTabs();
    }
  }

  private renderTabs() {
    const snapshots = flightRecorder.getSnapshots();
    const liveBtn = element('button', 'flight-log-tab-live',
        this.selectedId == 'live' ? pillClass.plus(pillActiveClass) : pillClass, 'Live') as HTMLButtonElement;
    liveBtn.type = 'button';
    liveBtn.onclick = () => {
      this.selectedId = 'live';
      this.render();
    };

    const snapBtns = snapshots.map((snap, idx) => {
      const active = this.selectedId == snap.id;
      const cls = active
          ? pillClass.plus(pillIncidentClass).plus(pillActiveClass)
          : pillClass.plus(pillIncidentClass);
      const btn = element('button', `flight-log-tab-${idx}`, cls, pillLabel(snap)) as HTMLButtonElement;
      btn.type = 'button';
      btn.title = `${displayFlightText(snap.reason)} at ${formatTimeMs(snap.t)}`;
      btn.onclick = () => {
        this.selectedId = snap.id;
        this.render();
      };
      return btn;
    });

    this.tabsEl.replaceChildren(liveBtn, ...snapBtns);
  }

  private summaryCard(labelText: string, primary: string, secondary?: string, tone?: 'danger' | 'warn'): HTMLElement {
    const cls = tone == 'danger' ? summaryCardClass.plus(summaryDangerClass)
        : tone == 'warn' ? summaryCardClass.plus(summaryWarnClass)
        : summaryCardClass;
    const valCls = tone == 'danger' ? summaryValDangerClass
        : tone == 'warn' ? summaryValWarnClass
        : summaryValClass;
    const children: HTMLElement[] = [
      panel('', summaryKeyClass, labelText),
      panel('', valCls, primary || '\u2014'),
    ];
    if (secondary) {
      children.push(panel('', summarySubClass, secondary));
    }
    return panel('', cls, children);
  }

  private formatZeroSummary(ev: FlightEvent | undefined): { primary: string; secondary?: string } {
    if (!ev) return {primary: '\u2014'};
    const meta: string[] = [formatTimeShort(ev.t)];
    if (ev.tool != undefined) meta.push(`T${ev.tool}`);
    if (ev.tlo != undefined) meta.push(`TLO ${formatOffset(ev.tlo)}`);
    return {primary: ev.text, secondary: meta.join(' \u00b7 ')};
  }

  private render() {
    this.renderTabs();
    const snap = this.currentSnapshot();
    const isIncident = snap.id != 'live';

    // 1. Summary grid
    const activeTool = snap.tools.find(t => t.number == snap.activeTool);
    const toolPrimary = snap.activeTool > 0
      ? `T${snap.activeTool}${activeTool ? ` \u00b7 ${activeTool.name}` : ''}`
      : 'T0 (none)';
    const toolSecondary = snap.activeTool > 0
      ? activeTool
        ? `Offset ${formatOffset(activeTool.offset)} \u00b7 ${activeTool.measured ? 'measured' : 'unmeasured'}`
        : 'unmeasured'
      : `Units: ${snap.units == 'G20' ? 'in (G20)' : 'mm (G21)'}`;
    const toolTone = snap.activeTool > 0 && (!activeTool || !activeTool.measured) ? 'warn' : undefined;

    const g54Primary = snap.g54 ? `G54 ${formatCoordsCompact(snap.g54, true)}` : 'G54 \u2014';
    const tloPart = `TLO ${snap.tlo != undefined ? formatOffset(snap.tlo) : '\u2014'}`;
    const g92Part = snap.g92 && snap.g92.some(v => Math.abs(v) > 0.005)
      ? ` \u00b7 G92 ${formatCoordsCompact(snap.g92, true)}`
      : '';

    const zWarn = lastZeroZWarning(snap);
    const zZero = this.formatZeroSummary(snap.lastZeroZ);
    const zSub = [zZero.secondary, zWarn].filter(Boolean).join(' \u00b7 ');
    const xyZero = this.formatZeroSummary(snap.lastZeroXY);

    const progSample = latestProgramSample(snap);
    const progPrimary = snap.program || progSample?.sdFile || '\u2014';
    const progSecondary = progSample?.execLine != undefined || progSample?.gcodeLine != undefined
      ? `${formatSampleLine(progSample)}${progSample.sdPercent != undefined ? ` (${progSample.sdPercent.toFixed(1)}%)` : ''}`
      : progSample?.sdPercent != undefined ? `${progSample.sdPercent.toFixed(1)}%` : undefined;

    this.summaryEl.replaceChildren(
      this.summaryCard('Trigger / Time', displayFlightText(snap.reason), `${formatTimeMs(snap.t)} \u00b7 ${snap.units == 'G20' ? 'in' : 'mm'}`, isIncident ? 'danger' : undefined),
      this.summaryCard('Active Tool', toolPrimary, toolSecondary, toolTone),
      this.summaryCard('G54 / TLO ($#)', g54Primary, `${tloPart}${g92Part}`),
      this.summaryCard('Last Z Zero', zZero.primary, zSub || undefined, zWarn ? 'warn' : undefined),
      this.summaryCard('Last XY Zero', xyZero.primary, xyZero.secondary),
      this.summaryCard('Program / Line', progPrimary, progSecondary),
    );

    // 2. Compact tool table strip
    if (snap.tools.length > 0) {
      this.toolsRowEl.style.display = '';
      const chips = snap.tools.map(t => {
        const cls = t.measured ? toolChipClass : toolChipClass.plus(toolChipWarnClass);
        return element('span', '', cls, `T${t.number}: ${formatOffset(t.offset)}${t.measured ? '' : ' (unmeasured)'}`);
      });
      this.toolsRowEl.replaceChildren(
        element('span', '', toolsStripLabelClass, 'Tools'),
        ...chips,
      );
    } else {
      this.toolsRowEl.style.display = 'none';
      this.toolsRowEl.replaceChildren();
    }

    // 3. Events list
    if (snap.events.length == 0) {
      this.eventsEl.replaceChildren(panel('', emptyStateClass.plus(compactEmptyClass), 'No events recorded yet'));
    } else {
      const rows = snap.events.map(ev => {
        const ctx: string[] = [];
        if (ev.tool != undefined && ['zero', 'tool', 'probe', 'run'].includes(ev.kind)) {
          ctx.push(`T${ev.tool}`);
        }
        if (ev.tlo != undefined && ['zero', 'run'].includes(ev.kind)) {
          ctx.push(`TLO ${ev.tlo.toFixed(2)}`);
        }
        const meta = ctx.length > 0 ? ` (${ctx.join(' ')})` : '';
        return panel('', eventRowClass, [
          element('span', '', monoTimeClass, formatTimeMs(ev.t)),
          element('span', '', kindBadgeClass.plus(eventKindClass(ev.kind)), ev.kind),
          element('span', '', eventTextClass, `${displayFlightText(ev.text)}${meta}`),
        ]);
      });
      this.eventsEl.replaceChildren(...rows);
      this.eventsEl.scrollTop = this.eventsEl.scrollHeight;
    }

    // 4. Motion trail table
    if (snap.telemetry.length == 0) {
      this.telemetryEl.replaceChildren(panel('', emptyStateClass.plus(compactEmptyClass), 'No telemetry recorded yet'));
    } else {
      const table = document.createElement('table');
      table.className = tableClass.name;
      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      for (const col of ['Time', 'State', 'MPos (X,Y,Z)', 'WPos (X,Y,Z)', 'Pins', 'Line']) {
        const th = document.createElement('th');
        th.textContent = col;
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (const s of snap.telemetry) {
        const tr = document.createElement('tr');
        const alertRow = s.state == 'Alarm' || Boolean(s.pins && /[EFXYZ]/.test(s.pins));
        if (alertRow) {
          tr.className = alertRowClass.name;
        }
        const lineText = formatSampleLine(s, '\u2014');
        const cells = [
          formatTimeMs(s.t),
          s.state,
          formatCoordsCompact(s.mpos),
          formatCoordsCompact(s.wpos),
          s.pins || '\u2014',
          lineText,
        ];
        for (const text of cells) {
          const td = document.createElement('td');
          td.textContent = text;
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      this.telemetryEl.replaceChildren(table);
      this.telemetryEl.scrollTop = this.telemetryEl.scrollHeight;
    }

    // 5. Footer info & clear button state
    const hasData = flightRecorder.getSnapshots().length > 0
        || snap.events.length > 0
        || snap.telemetry.length > 0
        || snap.lastZeroZ != undefined
        || snap.lastZeroXY != undefined;
    this.clearBtn.disabled = !hasData;
    const prefix = isIncident ? 'Frozen incident' : 'Live buffer';
    this.footerInfoEl.textContent = `${prefix} \u00b7 ${snap.events.length} events \u00b7 ${snap.telemetry.length} samples \u00b7 persisted locally`;
  }

  private copyReport() {
    const report = formatFlightReport(this.currentSnapshot());
    const showFeedback = (labelText: string) => {
      this.copyBtn.textContent = labelText;
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copyBtn.textContent = 'Copy report';
      }, 1500);
    };
    const clip = typeof navigator != 'undefined' ? navigator.clipboard : undefined;
    // navigator.clipboard is missing outside secure contexts (the UI served over http:// from the
    // controller) and can be refused; a hidden textarea + execCommand('copy') covers both ([R301])
    const fallback = () => showFeedback(copyWithTextarea(report) ? 'Copied' : 'Copy failed');
    if (clip && typeof clip.writeText == 'function') {
      Promise.resolve(clip.writeText(report))
          .then(() => showFeedback('Copied'))
          .catch(fallback);
    } else {
      fallback();
    }
  }

  private clearAll() {
    flightRecorder.clear();
    this.selectedId = 'live';
    this.render();
  }
}

/** Copies `text` through a hidden textarea and `execCommand('copy')`; whether it worked. */
function copyWithTextarea(text: string): boolean {
  if (typeof document == 'undefined' || typeof document.execCommand != 'function') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  const active = document.activeElement as HTMLElement | null;
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  active?.focus?.();
  return ok;
}

const dialogClass = cssClass('flightLogDialog', css`
  width: min(96vw, 1100px);
`)

const bodyClass = cssClass('flightLogBody', css`
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 74vh;
  overflow: hidden;
  min-width: 0;
`)

const tabsRowClass = cssClass('flightLogTabs', css`
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
`)

const pillClass = cssClass('flightLogPill', css`
  width: auto;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--card-border);
  background: var(--card-bg);
  color: var(--text);
  font-size: 1.45rem;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
`)

const pillIncidentClass = cssClass('flightLogPillIncident', css`
  border-color: var(--danger);
  color: var(--msg-error);
  background: var(--danger-soft);
`)

const pillActiveClass = cssClass('flightLogPillActive', css`
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
`)

const summaryGridClass = cssClass('flightLogSummary', css`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
`)

const summaryCardClass = cssClass('flightLogCard', css`
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  text-align: left;
  min-width: 0;
  box-sizing: border-box;
`)

const summaryDangerClass = cssClass('flightLogCardDanger', css`
  border-color: var(--danger);
  background: var(--danger-soft);
`)

const summaryWarnClass = cssClass('flightLogCardWarn', css`
  border-color: var(--warning);
  background: var(--warning-soft);
`)

const summaryKeyClass = cssClass('flightLogCardKey', css`
  font-size: 1.25rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
`)

const summaryValClass = cssClass('flightLogCardVal', css`
  font-size: 1.55rem;
  font-weight: 600;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const summaryValDangerClass = cssClass('flightLogCardValDanger', css`
  font-size: 1.55rem;
  font-weight: 700;
  color: var(--msg-error);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const summaryValWarnClass = cssClass('flightLogCardValWarn', css`
  font-size: 1.55rem;
  font-weight: 700;
  color: var(--msg-warning);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const summarySubClass = cssClass('flightLogCardSub', css`
  font-size: 1.3rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`)

const toolsStripClass = cssClass('flightLogToolsStrip', css`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 5px 8px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-sm);
`)

const toolsStripLabelClass = cssClass('flightLogToolsLabel', css`
  font-size: 1.25rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  margin-right: 4px;
`)

const toolChipClass = cssClass('flightLogToolChip', css`
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--card-header);
  color: var(--text);
  font-size: 1.3rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`)

const toolChipWarnClass = cssClass('flightLogToolChipWarn', css`
  background: var(--warning-soft);
  color: var(--msg-warning);
`)

const splitGridClass = cssClass('flightLogSplit', css`
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr);
  gap: 10px;
  min-height: 0;
  flex: 1;
`)

const sectionPanelClass = cssClass('flightLogSection', css`
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  background: var(--card-bg);
  border: 1px solid var(--card-border);
  border-radius: var(--radius-md);
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
`)

const panelTitleClass = cssClass('flightLogSectionTitle', css`
  padding-bottom: 4px;
  border-bottom: 1px solid var(--row-sep);
`)

const scrollBoxClass = cssClass('flightLogScroll', css`
  overflow: auto;
  max-height: 36vh;
  min-height: 160px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  text-align: left;
`)

const compactEmptyClass = cssClass('flightLogEmpty', css`
  padding: 20px 10px;
  font-size: 1.5rem;
`)

const eventRowClass = cssClass('flightLogEventRow', css`
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 2px 0;
  border-bottom: 1px solid var(--row-sep);
  font-size: 1.35rem;
  min-width: 0;
`)

const monoTimeClass = cssClass('flightLogTime', css`
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 1.25rem;
  color: var(--muted);
  white-space: nowrap;
  flex-shrink: 0;
`)

const kindBadgeClass = cssClass('flightLogBadge', css`
  display: inline-block;
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  font-size: 1.15rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  white-space: nowrap;
  flex-shrink: 0;
`)

const badgeDangerClass = cssClass('flightLogBadgeDanger', css`
  background: var(--danger-soft);
  color: var(--msg-error);
`)

const badgeWarnClass = cssClass('flightLogBadgeWarn', css`
  background: var(--warning-soft);
  color: var(--msg-warning);
`)

const badgeAccentClass = cssClass('flightLogBadgeAccent', css`
  background: var(--accent-soft);
  color: var(--accent-text);
`)

const badgeMutedClass = cssClass('flightLogBadgeMuted', css`
  background: var(--card-header);
  color: var(--muted);
`)

const eventTextClass = cssClass('flightLogEventText', css`
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 1.3rem;
  color: var(--text);
  overflow-wrap: anywhere;
  min-width: 0;
`)

const tableClass = cssClass('flightLogTable', css`
  width: 100%;
  border-collapse: collapse;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 1.25rem;
  font-variant-numeric: tabular-nums;
`)

cssClass('flightLogTable th', css`
  position: sticky;
  top: 0;
  background: var(--card-header);
  color: var(--muted);
  font-weight: 700;
  text-align: left;
  padding: 4px 6px;
  white-space: nowrap;
  border-bottom: 1px solid var(--card-border);
`)

cssClass('flightLogTable td', css`
  padding: 3px 6px;
  color: var(--text);
  border-bottom: 1px solid var(--row-sep);
  white-space: nowrap;
`)

const alertRowClass = cssClass('flightLogAlertRow', css`
  background: var(--danger-soft);
`)
