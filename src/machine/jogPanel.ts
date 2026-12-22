import { CANCEL_JOG_CMD, sendCommand, sendCommandAndGetStatus } from '../http/http';
import { btnIcon, button, getButton } from '../ui/button';
import { isMmMode, mmToCurrent, mmToDisplay } from './modal';
import { Content, getElement, isInputFocused, panel } from '../ui/ui';
import { css, cssClass, setToggled } from '../ui/commonStyles';
import { Icon } from '../ui/icons';
import { SelectOption, SelectSetting } from '../config/settings';
import { SettingButtonGroup } from '../ui/toggleButton';
import { preferences, TAB_TOOLS } from '../config/preferences';
import { isOffline } from '../http/connection';
import { toolsLive } from '../ui/toolAccess';
import { machineSettings } from '../config/machinesettings';
import { JogDebouncer } from './jogDebouncer';
import { KEYBOARD_JOGGING_ONLY } from '../config/jogConfig';
import { EventChannel } from '../events/eventchannel';
import { connectionChannel, preferencesChannel, tabSelectChannel, toolTableChannel } from '../events/eventbus';

/** Jogging is not allowed while a program runs; set by ui/program.ts from the machine state. */
let joggingAllowed = true;
/** Tells the jog panels when jogging becomes allowed or not (only this module's panels listen). */
const joggingAllowedChannel = new EventChannel<boolean>();

export function setJoggingAllowed(allowed: boolean) {
  if (allowed != joggingAllowed) {
    joggingAllowed = allowed;
    joggingAllowedChannel.sendEvent(allowed);
  }
}

const STEP = "step";
const debounceDelayMs = 100

type Axis = "X" | "Y" | "Z"
type Dir = "-" | "+"

class Jog {
  axis: Axis
  dir: Dir
  feed: number
  icon: SVGSVGElement

  constructor(axis: Axis, dir: Dir, feed: number, icon: SVGSVGElement) {
    this.axis = axis
    this.dir = dir
    this.feed = feed
    this.icon = icon
  }
}

const xPosJog = new Jog("X", "+", 100, btnIcon(Icon.left))
const xNegJog = new Jog("X", "-", 100, btnIcon(Icon.right))
const yPosJog = new Jog("Y", "+", 100, btnIcon(Icon.down))
const yNegJog = new Jog("Y", "-", 100, btnIcon(Icon.up))
const zPosJog = new Jog("Z", "+", 100, btnIcon(Icon.down))
const zNegJog = new Jog("Z", "-", 100, btnIcon(Icon.up))

const keyboardJogs = new Map<string, Jog>([
  ["ArrowLeft", xPosJog],
  ["ArrowRight", xNegJog],
  ["ArrowUp", yNegJog],
  ["ArrowDown", yPosJog],
  ["PageDown", zNegJog],
  ["PageUp", zPosJog],
])


function createJogSetting(): SelectSetting {
  if (KEYBOARD_JOGGING_ONLY) {
    return new SelectSetting("jog.rate", STEP, [
      new SelectOption(0, STEP, "Step", Icon.walk),  // one 0.01 mm (0.001") step per key press
      new SelectOption(1, "1", `${preferences.jogRate(1)}%`),
      new SelectOption(2, "2", `${preferences.jogRate(2)}%`),
      new SelectOption(3, "3", `${preferences.jogRate(3)}%`),
      new SelectOption(4, "4", `${preferences.jogRate(4)}%`),
      new SelectOption(5, "5", `${preferences.jogRate(5)}%`)
    ]);
  }
  return new SelectSetting("speeds", STEP, [
    new SelectOption(0, STEP, STEP),
    new SelectOption(1, "1", "", Icon.walk),
    new SelectOption(2, "2", "", Icon.run),
    new SelectOption(3, "3", "", Icon.sprint)
  ]);
}

/**
 * Owns the jog speed setting and the window keyboard listeners. There is exactly one instance,
 * shared by every JogPanel (one per tab), so a key press starts exactly one jog no matter how many
 * panels exist.
 */
class JogController {
  private onTools = false
  readonly setting: SelectSetting = createJogSetting()
  private readonly keyDebouncers: Map<string, JogDebouncer> = new Map()

  constructor() {
    keyboardJogs.forEach((jog, key) => {
      this.keyDebouncers.set(key, new JogDebouncer(debounceDelayMs,
        () => this.startJog(jog),
        () => this.cancelJog()
      ));
    })
    tabSelectChannel.register(e => this.onTools = e.tabId == TAB_TOOLS, 'jog');
    connectionChannel.register(connected => {
      if (!connected) this.keyDebouncers.forEach(d => d.reset());
    }, 'jog');
    window.addEventListener("keydown", this.handleKeyDown)
    window.addEventListener("keyup", this.handleKeyUp)
    window.addEventListener("blur", this.handleBlur)
  }

  private allowed() {
    return joggingAllowed && !isOffline() && (!this.onTools || toolsLive());
  }

  startJog(jog: Jog) {
    if (!this.allowed()) return;
    if (this.setting.getValue() == STEP) {
      let step = isMmMode() ? "0.01" : "0.001"
      let feed = mmToDisplay(100);
      sendCommandAndGetStatus(`$J=G91 F${feed} ${jog.axis}${jog.dir}${step}`);
    } else {
      let i = this.setting.index();
      let feedPercent = Number(preferences.jogRate(i)) / 100.0;
      // the template default until config.yaml is loaded; 1000 mm/min if the axis isn't in the template
      let maxFeed = machineSettings.getOrTemplateDefault(`/axes/${jog.axis}/max_rate_mm_per_min`, 1000);
      let feed = mmToCurrent(maxFeed * feedPercent)
      sendCommandAndGetStatus(`$J=G91 F${feed.toFixed(2)} ${jog.axis}${jog.dir}1000`);
    }
  }

  cancelJog(btn?: HTMLButtonElement) {
    if (btn) setToggled(btn, false)
    console.log("Cancel Jog")
    if (!isOffline()) sendCommand(CANCEL_JOG_CMD);
  }

  private handleBlur = () => {
    // Stop machine and reset all debouncers so keys never stay stuck after focus returns.
    this.keyDebouncers.forEach(d => d.reset());
    if (!isOffline()) sendCommand(CANCEL_JOG_CMD);
  }

  private handleKeyDown = (event: KeyboardEvent) => {
    const activeTag = document.activeElement?.tagName;
    const editableFocused = activeTag == 'INPUT' || activeTag == 'TEXTAREA' || activeTag == 'SELECT';
    if (event.repeat || isInputFocused || editableFocused || !this.allowed()) return;
    const jog = keyboardJogs.get(event.key);
    if (jog == undefined) return;
    if (this.setting.getValue() == STEP) {
      // Each tap in step mode is a discrete small move: never debounce or cancel on keyup.
      this.startJog(jog);
      event.preventDefault();
      return;
    }
    const debouncer = this.keyDebouncers.get(event.key);
    if (debouncer != undefined) {
      // Cancel any other key's pending stop timeout so its global jog-cancel won't abort this new jog.
      this.keyDebouncers.forEach((other, key) => {
        if (key != event.key && other.isStopping()) {
          other.reset();
        }
      });
      debouncer.handleStart();
      event.preventDefault();
    }
  }

  private handleKeyUp = (event: KeyboardEvent) => {
    const debouncer = this.keyDebouncers.get(event.key);
    if (debouncer != undefined) {
      debouncer.handleEnd();
      event.preventDefault();
    }
  }
}

// Created lazily, on the first JogPanel, so preferences are loaded before the speed labels are built.
let jogController: JogController | undefined

function getJogController(): JogController {
  jogController ??= new JogController()
  return jogController
}

/** The jog speed buttons (and on-screen jog buttons) for one tab. */
export class JogPanel {
  private readonly controller: JogController = getJogController()
  private readonly feedGroup: SettingButtonGroup = new SettingButtonGroup(this.controller.setting)
  private readonly jogButtons: HTMLButtonElement[] = []

  create(inline = false) {
    let feedButtons = this.feedGroup.build();
    const updateEnabled = () => {
      const enabled = joggingAllowed && !isOffline() && (!inline || toolsLive());
      for (const b of [...feedButtons, ...this.jogButtons]) {
        b.disabled = !enabled;
        b.style.opacity = enabled ? '' : '0.4';  // the selected speed has an inline colour: dim instead
      }
    };
    joggingAllowedChannel.register(updateEnabled, 'jog-panel');
    connectionChannel.register(updateEnabled, 'jog-panel');
    if (inline) toolTableChannel.register(updateEnabled, 'jog-panel');
    const el = KEYBOARD_JOGGING_ONLY
      ? panel('', inline ? inlineJogPanelClass : keyboardJogPanelClass, [
          feedButtons[0],
          feedButtons[1],
          feedButtons[2],
          feedButtons[3],
          feedButtons[4],
          feedButtons[5],
        ])
      : panel('', jogPanelClass, [
          feedButtons[0],
          this.jogButton(yPosJog),
          feedButtons[1],
          this.jogButton(zPosJog),
          this.jogButton(xPosJog),
          panel("X/Y", undefined, "X / Y"),
          this.jogButton(xNegJog),
          panel("Z", undefined, "Z"),
          feedButtons[2],
          this.jogButton(yNegJog),
          feedButtons[3],
          this.jogButton(zNegJog),
        ]);
    const updateVisible = () => {
      const visible = Boolean(preferences.showJogBar?.());
      el.hidden = !visible;
      el.style.display = visible ? '' : 'none';
    };
    updateEnabled();
    updateVisible();
    preferencesChannel.register(updateVisible, 'jog-panel');
    return el;
  }

  private jogButton = (jog: Jog) => {
    let id = jog.axis + jog.dir
    let btn = button(id, jog.icon, `Move ${jog.axis}`, undefined, jog.axis);
    this.jogButtons.push(btn);
    new JogDebouncer(debounceDelayMs,
      () => {
        setToggled(btn, true)
        this.controller.startJog(jog)
      },
      () => this.controller.cancelJog(btn)
    ).registerListener(btn)
    return btn
  }
}

const jogPanelClass = cssClass("jogPanel", css`
    display: grid;
    grid-template-columns: 1fr 1fr 1fr 1fr;
    grid-template-rows: 1fr 1fr 1fr;
    gap: 10px;
    height: 100%;
`)

const keyboardJogPanelClass = cssClass("keyboardJogPanelClass", css`
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 10px;
    width: 100%;
`)

cssClass("keyboardJogPanelClass .btn", css`
    height: var(--ctrl-md);
    padding: 0 0.4em;
    border-radius: var(--radius-sm);
`)

const inlineJogPanelClass = cssClass("inlineJogPanel", css`
    display: grid;
    grid-template-columns: repeat(6, auto);
    gap: 5px;
    align-items: center;
`)

cssClass("inlineJogPanel .btn", css`
    height: 38px;
    min-width: 2.8em;
    padding: 0 0.42em;
    font-size: 1.85rem;
`)
