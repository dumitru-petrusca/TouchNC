import {btnIcon, button} from '../ui/button';
import {Icon} from '../ui/icons';
import {CssClass, setToggled} from '../ui/commonStyles';
import {StockMesh} from './stockBox';
import {Viewer3D, ViewerVisibility, ViewName} from './viewer3d';

/**
 * What the two 3D previews have in common: the Program page's G-code preview (display.ts) and the
 * Manual page's preview of a conversational milling operation (ui/conversational/preview3d.ts).
 *  - the 3D viewer, created on demand (WebGL needs an attached element) with errors reported;
 *  - the toolbar buttons: views, fit, and the layer toggles (toolpaths, rapids, stock) showing their state;
 *  - scheduling of the stock simulation: delayed, and replaced by a newer one.
 * The owners keep their own layout, overlays and messages.
 */

/** The toolbar buttons of a preview; the titles differ between the pages. */
export interface PreviewToolbarOptions {
  /** The view buttons, in order: the view, the button title, the icon. */
  views: [ViewName, string, Icon][]
  /** The title of the button that fits the drawing in the view. */
  fitTitle: string
  /** The titles of the layer toggles. */
  layerTitles: Record<keyof ViewerVisibility, string>
  /** An extra class for each button. */
  buttonClass?: CssClass
}

const LAYERS: [keyof ViewerVisibility, Icon][] = [['paths', Icon.toolpaths], ['rapids', Icon.rapids], ['stock', Icon.stock]];

export class PreviewController {
  private current?: Viewer3D
  /** The layer toggle buttons by layer: one per toolbar (a preview can have several toolbars). */
  private readonly toggles = new Map<keyof ViewerVisibility, HTMLButtonElement[]>()
  /** Identifies the latest simulation: the results of older ones are dropped. */
  private simToken = 0
  private simTimer?: ReturnType<typeof setTimeout>

  /** @param onViewerError told why the viewer could not be created (e.g. no WebGL) */
  constructor(private readonly onViewerError: (error: unknown) => void) {
  }

  /** The 3D viewer, once created. */
  get viewer(): Viewer3D | undefined {
    return this.current;
  }

  /** Creates the viewer in `holder` if there is none yet; undefined if it cannot be created. */
  ensureViewer(holder: HTMLElement): Viewer3D | undefined {
    if (!this.current) {
      try {
        this.current = new Viewer3D(holder);
      } catch (e) {
        this.onViewerError(e);
        return undefined;
      }
      this.syncToggles();
    }
    return this.current;
  }

  /** The view, fit and layer toggle buttons, for the owner to place. They do nothing until there is a viewer. */
  toolbarButtons(options: PreviewToolbarOptions): HTMLButtonElement[] {
    const cls = options.buttonClass;
    const buttons = options.views.map(([view, title, icon]) =>
        button('', btnIcon(icon), title, () => this.current?.setView(view), '', cls));
    buttons.push(button('', btnIcon(Icon.fitView), options.fitTitle, () => this.current?.fit(), '', cls));
    for (const [key, icon] of LAYERS) {
      const b = button('', btnIcon(icon), options.layerTitles[key], () => {
        const v = this.current?.getVisibility();
        if (v) {
          this.current!.setVisibility({[key]: !v[key]});
          this.syncToggles();
        }
      }, '', cls);
      this.toggles.set(key, [...(this.toggles.get(key) ?? []), b]);
      buttons.push(b);
    }
    this.syncToggles();
    return buttons;
  }

  /** Shows the viewer's layer visibility on the toggle buttons (call after changing it). */
  syncToggles() {
    const v = this.current?.getVisibility();
    if (v) {
      // the selected-state colour used by the other toggle buttons of the app (e.g. jog speeds)
      this.toggles.forEach((buttons, key) => buttons.forEach(b => setToggled(b, !!v[key])));
    }
  }

  /** Drops the pending or running simulation: its result will not be shown. */
  cancelSimulation() {
    this.simToken++;
    if (this.simTimer) {
      clearTimeout(this.simTimer);
      this.simTimer = undefined;
    }
  }

  /**
   * Runs `simulate` after `delayMs` (lets the browser paint the toolpaths first, and runs only the last
   * of quick successive changes), replacing the pending or running simulation.
   * @param done gets the mesh, if this is still the latest simulation and there is a viewer
   * @param failed gets every failure; `current` is false if a newer simulation replaced this one
   */
  simulateLater(delayMs: number, simulate: () => Promise<StockMesh>, done: (viewer: Viewer3D, mesh: StockMesh) => void,
                failed: (error: unknown, current: boolean) => void) {
    this.cancelSimulation();
    const token = this.simToken;
    this.simTimer = setTimeout(() => {
      this.simTimer = undefined;
      if (token != this.simToken) {
        return;
      }
      simulate().then(mesh => {
        if (token == this.simToken && this.current) {
          done(this.current, mesh);
        }
      }).catch(e => failed(e, token == this.simToken));
    }, delayMs);
  }
}
