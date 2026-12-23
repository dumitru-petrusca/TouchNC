import {mergeToolDraft, ToolSnapshot} from './toolDraft';
import {messages} from '../messages/messages';
import {serverUrl} from '../http/http';

/** The cache is the last controller snapshot. A draft is kept separately, including the exact
 * baseline it was edited against. Never use a fresh controller read as a missing baseline. [R266] */
const KEY = 'touchnc.tools.draft';
interface Draft {
  source: string
  base: ToolSnapshot
  edited: ToolSnapshot
  replaced: number[]
}

export function controllerAddress(): string {
  return typeof serverUrl == 'function' ? serverUrl() : '';
}

export class OfflineTools {
  private draft?: Draft;
  private corrupt = false;
  private risk = new Set<number>();

  get pending() { return !!this.draft; }
  get edited() { return this.draft?.edited; }
  needsMeasurement(n: number, ref = 1) { return this.risk.has(n) || this.risk.has(ref); }

  restore(decode: (value: ToolSnapshot) => ToolSnapshot) {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return;
      const d: Draft = JSON.parse(raw);
      if (typeof d.source != 'string' || !Array.isArray(d.replaced) || d.replaced.some(n =>
        !Number.isInteger(n) || n < 1 || n > d.base.tools.length)) throw new Error('Invalid draft');
      this.draft = {...d, base: decode(d.base), edited: decode(d.edited)};
      this.computeRisk();
    } catch {
      this.corrupt = true;
      messages.warning('Cannot read offline tool edits. The saved draft was not overwritten.');
    }
  }

  private computeRisk() {
    const d = this.draft;
    this.risk = new Set(d ? mergeToolDraft(d.base, d.edited, d.base, d.replaced).risk : []);
  }

  private persist() {
    if (this.corrupt) return;
    try {
      if (this.draft) localStorage.setItem(KEY, JSON.stringify(this.draft));
      else localStorage.removeItem(KEY);
    } catch {
      messages.warning('Cannot save offline tool edits on this device.');
    }
  }

  edit(source: string, base: ToolSnapshot, edited: ToolSnapshot, replaced: number[]) {
    const d = this.draft ?? {source, base, edited, replaced: []};
    this.draft = {...d, edited, replaced: [...new Set([...d.replaced, ...replaced])]};
    this.computeRisk();
    this.persist();
  }

  /** Read the live table before calling. Check the connection and idle state again at each write.
   * No draft slot offset ever goes on the wire. Partial writes leave the draft available. */
  async sync(live: ToolSnapshot, io: {
    idle: () => boolean
    invalidate: (risk: number[]) => void
    writeSlot: (n: number, name: string, liveOffset: number, allowed: () => boolean) => Promise<void>
    writeFile: (merged: ToolSnapshot) => Promise<void>
    commit: (merged: ToolSnapshot) => void
  }) {
    const d = this.draft;
    if (!d) return;
    if (!d.source || d.source != controllerAddress() || this.corrupt) {
      messages.warning('Offline tool edits pending: cannot verify the original controller and table.');
      return;
    }
    const allowed = () => this.draft === d && io.idle() && d.source == controllerAddress();
    const ensureIdle = () => { if (!allowed()) throw new Error('Controller no longer idle or connected'); };
    const {merged, risk, conflicts, changed, holdersChanged} = mergeToolDraft(d.base, d.edited, live, d.replaced);
    ensureIdle();
    if (changed.length || holdersChanged) {
      // Invalidate first: even a partial write must not leave a stale measurement trusted.
      io.invalidate(risk);
      for (const n of changed) {
        const slot = merged.tools[n - 1], current = live.tools[n - 1];
        const offset = d.replaced.includes(n) || slot.name == '--' ? 0 : current.offset;
        if (slot.name == current.name && offset == current.offset) continue;
        ensureIdle();
        await io.writeSlot(n, slot.name, offset, allowed);
        ensureIdle();
        // Remember acknowledged name writes, so a failed file upload can be retried without
        // treating our own firmware echo as a competing tool change.
        // A changed name no longer matches the old saved geometry until tools.json is written.
        d.base.tools[n - 1] = slot.name == current.name ? {...current, offset} : {number: n, name: slot.name, offset};
        this.persist();
      }
      ensureIdle();
      await io.writeFile(merged);
      ensureIdle();
      io.commit(merged);
    }
    if (conflicts.length) {
      // Retain only the unresolved edits against their original bases; do not replay successful
      // replacements, and include unrelated live changes next time the user goes offline.
      const base = {...merged, tools: [...merged.tools], saved: {...merged.saved}, holders: [...merged.holders]};
      const edited = {...merged, tools: [...merged.tools], saved: {...merged.saved}, holders: [...merged.holders]};
      for (const conflict of conflicts) {
        for (const [dest, src] of [[base, d.base], [edited, d.edited]] as const) {
          if (conflict.startsWith('holder ')) {
            const id = conflict.slice(7);
            dest.holders = dest.holders.filter(h => h.id != id).concat(src.holders.filter(h => h.id == id));
          } else {
            const n = Number(conflict.slice(1));
            dest.tools[n - 1] = src.tools[n - 1];
            if (src.saved[n]) dest.saved[n] = src.saved[n];
            else delete dest.saved[n];
          }
        }
      }
      this.draft = {...d, base, edited, replaced: d.replaced.filter(n => conflicts.includes(`T${n}`))};
      messages.warning(`Offline tool edits pending: ${conflicts.join(', ')} changed on FluidNC.`);
    } else {
      this.draft = undefined;
    }
    this.computeRisk();
    this.persist();
  }
}
