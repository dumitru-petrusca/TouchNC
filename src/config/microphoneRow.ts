import {createBrowserAudioCapture, microphoneId, NO_SIGNAL, selectMicrophone} from '../cam/microphone';
import {statusReportChannel} from '../events/eventbus';
import {button} from '../ui/button';
import {css, cssClass} from '../ui/commonStyles';
import {panel} from '../ui/ui';
import {settingsControlClass, settingsInputClass, settingsLabelClass, settingsRowClass} from './settingsStyles';

/** The pane can be replaced on any preferences edit. Bind device listeners and mic ownership
 * to the actual DOM lifetime, including while the OS permission prompt is open ([R265]). */
class MicrophoneControls extends HTMLElement {
  private readonly select = document.createElement('select');
  private readonly meter = document.createElement('meter');
  private readonly status = panel('mic-status', micStatusClass);
  private readonly test = button('mic-test', 'Test', 'Test microphone locally', () => {
    if (this.controller) this.stop();
    else void this.start();
  }, '', settingsControlClass);
  private controller?: AbortController;
  private timeout?: ReturnType<typeof setTimeout>;
  private generation = 0;

  constructor() {
    super();
    this.select.id = 'mic-input';
    this.select.className = settingsInputClass.name;
    this.select.style.minWidth = '0';
    this.select.onchange = () => {
      this.stop();
      selectMicrophone(this.select.value);
      void this.refresh();
    };
    this.meter.id = 'mic-level';
    this.meter.setAttribute('aria-label', 'Microphone input level');
    this.meter.style.width = '100%';
    this.meter.style.height = '24px';
    this.status.setAttribute('role', 'status');
  }

  connectedCallback() {
    const label = document.createElement('label');
    label.htmlFor = this.select.id;
    label.textContent = 'Microphone';
    label.className = settingsLabelClass.name;
    this.replaceChildren(panel('', settingsRowClass, [label, this.select]),
        panel('', settingsRowClass, [this.meter, this.test]), this.status);
    this.populate([]);
    if (!navigator.mediaDevices?.getUserMedia) {
      this.select.disabled = this.test.disabled = true;
      this.status.textContent = 'Microphone access requires Electron, HTTPS or localhost.';
      return;
    }
    navigator.mediaDevices.addEventListener('devicechange', this.refresh);
    statusReportChannel.register(this.checkLock, 'mic-test');
    void this.refresh();
  }

  disconnectedCallback() {
    ++this.generation;
    navigator.mediaDevices?.removeEventListener('devicechange', this.refresh);
    statusReportChannel.unregister(this.checkLock);
    this.stop();
  }

  private readonly checkLock = ({state}: {state: {name: string}}) => {
    if (this.controller && ['Run', 'Hold', 'Door0', 'Door1'].includes(state.name)) this.stop();
  };

  private populate(inputs: MediaDeviceInfo[]) {
    const id = microphoneId();
    const options = [new Option('System default', '')];
    inputs.forEach((d, i) => options.push(new Option(d.label || `Microphone ${i + 1}`, d.deviceId)));
    if (id && !inputs.some(d => d.deviceId == id)) options.push(new Option('Saved mic unavailable', id));
    this.select.replaceChildren(...options);
    this.select.value = id;
    if (!this.controller) this.status.textContent = !inputs.length ? 'Tap Test to allow access and list microphones.' : '';
  }

  private readonly refresh = async () => {
    const generation = ++this.generation;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (generation == this.generation) this.populate(devices.filter(d =>
        d.kind == 'audioinput' && d.deviceId && d.deviceId != 'default'));
    } catch {
      if (generation == this.generation) this.status.textContent = 'Cannot list microphones. Check microphone access.';
    }
  };

  private stop(message = '') {
    this.controller?.abort();
    this.controller = undefined;
    clearTimeout(this.timeout);
    this.test.textContent = 'Test';
    this.test.title = 'Test microphone locally';
    this.meter.value = 0;
    this.status.textContent = message;
  }

  private async start() {
    const {signal} = this.controller = new AbortController();
    this.test.textContent = 'Stop';
    this.test.title = 'Stop microphone test';
    this.status.textContent = 'Opening microphone…';
    try {
      let heard = false;
      let blocks = 0;
      let label = '';
      const mic = await createBrowserAudioCapture(() => {}, {
        signal,
        onError: reason => this.stop(reason),
        onLevel: level => {
          this.meter.value = level;
          if (!heard && level > 0) {
            heard = true;
            this.status.textContent = label;
          } else if (!heard && ++blocks == 20) this.status.textContent = 'No input signal. Try another microphone.';
        },
      });
      if (signal.aborted) return;
      label = mic.label || 'Testing microphone…';
      this.status.textContent = label;
      void this.refresh();
      this.timeout = setTimeout(() => this.stop(heard ? 'Test complete.' : NO_SIGNAL), 15000);
    } catch (err) {
      if (!signal.aborted) this.stop(err instanceof Error ? err.message : 'Cannot open microphone.');
    }
  }
}

const micStatusClass = cssClass('micStatus', css`
  font-size: 1.45rem;
  color: var(--text);
  overflow-wrap: anywhere;
`);

export function microphoneRow(): HTMLElement {
  if (!customElements.get('touch-microphone')) customElements.define('touch-microphone', MicrophoneControls);
  return document.createElement('touch-microphone');
}
