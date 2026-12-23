/** Device IDs belong to this browser, not the controller's preferences ([R265]). */
const MIC_KEY = 'touchnc.microphone';
let sessionChoice: string | undefined;

export function microphoneId(): string {
  if (sessionChoice != undefined) return sessionChoice;
  try { return localStorage.getItem(MIC_KEY) || ''; } catch { return ''; }
}

export function selectMicrophone(id: string) {
  sessionChoice = id;
  try {
    if (id) localStorage.setItem(MIC_KEY, id);
    else localStorage.removeItem(MIC_KEY);
    sessionChoice = undefined;
  } catch { /* keep the selection for this session */ }
}

export interface AudioCaptureHandle {
  stop(): void
  label?: string
}

interface CaptureOptions {
  signal?: AbortSignal
  onError: (reason: string) => void
  onLevel?: (level: number) => void
}

export const NO_SIGNAL = 'No microphone signal. Check the input in Preferences → AI.';
export const NO_FRAMES = 'No audio frames received. Check microphone access and try again.';

/** RMS on a -60…0 dBFS scale. No audio leaves the device during the Preferences test. */
export function inputLevel(samples: Float32Array): number {
  let power = 0;
  for (const x of samples) power += x * x;
  return Math.min(1, Math.max(0, 1 + Math.log10(power / (samples.length || 1)) / 6));
}

const WORKLET = `
class Capture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0][0];
    if (channel) this.port.postMessage(channel);
    return true;
  }
}
registerProcessor('touchnc-pcm-capture', Capture);`;

function micError(err: unknown, id: string): Error {
  switch ((err as DOMException)?.name) {
    case 'AbortError':
      return err as Error;
    case 'NotAllowedError': case 'PermissionDeniedError':
      return new Error('Microphone permission denied. Allow microphone access and try again.');
    case 'OverconstrainedError': case 'NotFoundError': case 'DevicesNotFoundError':
      return new Error(id ? 'Selected microphone unavailable. Choose another in Preferences → AI.' : 'No microphone found.');
    case 'NotReadableError': case 'TrackStartError':
      return new Error('Cannot read the microphone. Check the device and other apps.');
    default: return err instanceof Error ? err : new Error('Could not access microphone.');
  }
}

/** Same mono capture path for the level test and dictation. Run Web Audio at the device's
 * native rate and collect 100 ms before resampling, not 128 frames at a time ([R264], [R265]). */
export async function createBrowserAudioCapture(
    onSamples: (samples: Float32Array, sampleRate: number) => void, options: CaptureOptions,
): Promise<AudioCaptureHandle> {
  const devices = navigator.mediaDevices;
  if (!devices?.getUserMedia) throw new Error('Microphone access requires Electron, HTTPS or localhost.');
  const id = microphoneId();
  const {signal, onLevel, onError} = options;
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
  // Start the context during the tap, before waiting for the permission prompt.
  const ctx = new AudioContext();
  let stream: MediaStream | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | ScriptProcessorNode | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const block = new Float32Array(Math.round(ctx.sampleRate / 10));
  let used = 0;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener('abort', stop);
    clearTimeout(timer);
    stream?.getTracks().forEach(track => track.stop());
    source?.disconnect();
    node?.disconnect();
    void ctx.close().catch(() => undefined);
    if (used && !signal?.aborted) onSamples(block.slice(0, used), ctx.sampleRate);
  };
  const fail = (reason: string) => {
    if (stopped) return;
    onError(reason);
    stop();
  };
  const watchdog = () => {
    clearTimeout(timer);
    timer = setTimeout(() => fail(NO_FRAMES), 3000);
  };
  const accept = (data: Float32Array) => {
    if (stopped) return;
    for (let i = 0; i < data.length;) {
      const count = Math.min(data.length - i, block.length - used);
      block.set(data.subarray(i, i + count), used);
      used += count;
      i += count;
      if (used == block.length) {
        used = 0;
        watchdog();
        onLevel?.(inputLevel(block));
        onSamples(block, ctx.sampleRate);
      }
    }
  };
  signal?.addEventListener('abort', stop, {once: true});
  try {
    if (ctx.state == 'suspended') void ctx.resume().catch(() => undefined);
    stream = await devices.getUserMedia({audio: {
      ...(id ? {deviceId: {exact: id}} : {}), channelCount: 1,
      echoCancellation: false, noiseSuppression: false, autoGainControl: true,
    }});
    if (stopped) {
      stream.getTracks().forEach(track => track.stop());
      throw new DOMException('Cancelled', 'AbortError');
    }
    const track = stream.getAudioTracks()[0];
    if (!track || track.readyState == 'ended') throw new Error('Microphone disconnected.');
    track.onended = () => fail('Microphone disconnected.');
    source = ctx.createMediaStreamSource(stream);
    if (ctx.audioWorklet && typeof AudioWorkletNode != 'undefined') {
      const url = URL.createObjectURL(new Blob([WORKLET], {type: 'application/javascript'}));
      try {
        await ctx.audioWorklet.addModule(url);
        node = new AudioWorkletNode(ctx, 'touchnc-pcm-capture', {channelCount: 1, channelCountMode: 'explicit'});
        node.port.onmessage = e => accept(e.data);
        node.onprocessorerror = () => fail(NO_FRAMES);
      } catch { /* file:// and older browsers may require ScriptProcessor */ }
      finally { URL.revokeObjectURL(url); }
    }
    if (stopped) throw new DOMException('Cancelled', 'AbortError');
    if (!node) {
      node = ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = e => accept(e.inputBuffer.getChannelData(0));
    }
    // Neither processor writes to the output: the graph stays active without mic playback.
    source.connect(node);
    node.connect(ctx.destination);
    watchdog();
    return {stop, label: track.label};
  } catch (err) {
    stop();
    throw micError(err, id);
  }
}
