/**
 * Real-time streaming speech-to-text client for the CAM assistant ([R264], [C5]).
 *
 * Streams 16 kHz mono 16-bit little-endian PCM from the browser/Electron microphone to
 * Gemini Transcribe Live 1 (`models/gemini-transcribe-live-1`) over the Gemini Live API
 * WebSocket (`v1beta` `BidiGenerateContent`) in `SMART` mode with CNC vocabulary biasing.
 */

export const LIVE_TRANSCRIBE_MODEL = 'gemini-transcribe-live-1';
export const LIVE_TRANSCRIBE_WS_BASE =
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
export const LIVE_TRANSCRIBE_SAMPLE_RATE = 16000;
/** 100 ms of 16 kHz mono audio = 1,600 Int16 samples (3,200 bytes). */
export const LIVE_TRANSCRIBE_CHUNK_SAMPLES = 1600;
const MAX_PRE_SETUP_CHUNKS = 12;
const CONNECT_TIMEOUT_MS = 15000;
const STOP_FLUSH_TIMEOUT_MS = 1800;

/** CNC, FluidNC, and TouchNC terms passed as `customVocabulary` biasing ([R264]). */
export const CNC_DICTATION_VOCABULARY: readonly string[] = [
  'TouchNC', 'FluidNC', 'G-code', 'STEP', 'CAM', 'DRO', 'WCS', 'RPM', 'IPM', 'SFM',
  'G54', 'G55', 'G56', 'G57', 'G58', 'G59', 'G0', 'G1', 'G2', 'G3', 'G20', 'G21', 'G90', 'G91',
  'M3', 'M4', 'M5', 'M6', 'M8', 'M9', 'M30',
  'Kurt', 'ER11', 'ER16', 'ER20', 'ER25', 'ER32', 'TG100', 'Weldon', 'collet', 'chuck',
  '3-jaw', '4-jaw', 'vise', 'jaws', 'parallels', 'sine plate', 'workholding', 'overhang',
  'adaptive', 'pocket', 'contour', 'slot', 'bore', 'peck', 'drill', 'spot drill', 'ream', 'reamer',
  'chamfer', 'countersink', 'counterbore', 'threadmill', 'engrave', 'Woodruff', 'undercut',
  'stepdown', 'stepover', 'stickout', 'climb', 'conventional', 'roughing', 'finishing',
  'rest machining', 'stock to leave', 'plunge', 'helical', 'retract', 'spindle', 'coolant',
  'feedrate', 'datum', 'origin', 'probe', 'tilt', 'setup', 'flutes',
  'endmill', 'ballnose', 'bullnose', 'chamfer mill', 'facemill', 'carbide', 'HSS',
  'aluminum', '6061', '7075', 'stainless', 'steel', 'brass', 'Delrin', 'titanium',
];

export interface LiveTranscriptUpdate {
  /** Full cumulative finalized transcript from `SMART` mode. */
  finalText: string
  /** Current speculative partial hypothesis while speaking. */
  interimText: string
  /** Combined display text (`finalText` + `interimText`). */
  combinedText: string
}

export interface LiveWebSocketLike {
  readonly readyState: number
  binaryType?: string
  onopen: ((ev: any) => void) | null
  onmessage: ((ev: { data: any }) => void) | null
  onerror: ((ev: any) => void) | null
  onclose: ((ev: { code?: number, reason?: string }) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface AudioCaptureHandle {
  stop(): void
}

export interface LiveTranscribeOptions {
  apiKey: string
  vocabulary?: readonly string[]
  sourceText?: string
  onReady?: () => void
  onTranscript: (update: LiveTranscriptUpdate) => void
  onEnd?: (finalText: string) => void
  onError: (message: string) => void
  /** Injectable WebSocket factory for unit tests. */
  createWebSocket?: (url: string) => LiveWebSocketLike
  /** Injectable microphone capture factory for unit tests. */
  createAudioCapture?: (onSamples: (samples: Float32Array, sampleRate: number) => void) => Promise<AudioCaptureHandle>
  /** Override flush timeout on stop (ms), primarily for unit tests. */
  stopFlushTimeoutMs?: number
  /** Override setup connect timeout (ms), primarily for unit tests. */
  connectTimeoutMs?: number
}

export interface LiveTranscribeSession {
  /** Stops mic capture, sends `audioStreamEnd`, waits briefly for final text, and closes. */
  stop(): Promise<string>
  /** Immediately stops mic capture and closes the socket without waiting. */
  abort(): void
}

const WS_OPEN = 1;

/** Joins cumulative finalized text and the active interim hypothesis without extra spaces. */
export function combineTranscript(finalText: string, interimText: string): string {
  const f = finalText.trim();
  const i = interimText.trim();
  if (!f) return i;
  if (!i) return f;
  return `${f} ${i}`;
}

/** Joins existing composer text with newly dictated text cleanly. */
export function joinDictationPrefix(prefix: string, dictated: string): string {
  const d = dictated.trim();
  if (!prefix) return d;
  if (!d) return prefix;
  return /\s$/.test(prefix) ? `${prefix}${d}` : `${prefix} ${d}`;
}

/** Removes any API key query parameter or literal key from error text before logging/displaying. */
export function sanitizeTranscribeError(message: string, apiKey?: string): string {
  let out = message.replace(/([?&]key=)[^&\s]+/gi, '$1[redacted]');
  const key = apiKey?.trim();
  if (key) {
    out = out.split(key).join('[redacted]');
  }
  return out;
}

/**
 * Converts mono Float32 samples at `inputSampleRate` to signed 16-bit PCM at `targetSampleRate`
 * (default 16 kHz) using boxcar averaging when downsampling to limit aliasing.
 */
export function downsampleTo16kPcm(
    input: Float32Array,
    inputSampleRate: number,
    targetSampleRate: number = LIVE_TRANSCRIBE_SAMPLE_RATE,
): Int16Array {
  if (input.length == 0 || inputSampleRate <= 0 || targetSampleRate <= 0) {
    return new Int16Array(0);
  }
  const floatToInt16 = (s: number): number => {
    const c = s < -1 ? -1 : s > 1 ? 1 : s;
    return c < 0 ? Math.round(c * 0x8000) : Math.round(c * 0x7fff);
  };
  if (inputSampleRate == targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      out[i] = floatToInt16(input[i]);
    }
    return out;
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outLen = Math.max(0, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  if (ratio > 1) {
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) {
        sum += input[j];
      }
      out[i] = floatToInt16(sum / (end - start));
    }
  } else {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = input[idx];
      const b = idx + 1 < input.length ? input[idx + 1] : a;
      out[i] = floatToInt16(a + (b - a) * frac);
    }
  }
  return out;
}

/** Encodes signed 16-bit PCM samples as little-endian bytes in base64. */
export function pcm16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, samples[i], true);
  }
  if (typeof btoa == 'function') {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      const slice = bytes.subarray(i, i + step);
      bin += String.fromCharCode(...slice);
    }
    return btoa(bin);
  }
  return Buffer.from(bytes).toString('base64');
}

/** Accumulates PCM samples into fixed-size chunks (100 ms at 16 kHz by default). */
export class PcmChunker {
  private buf: Int16Array;
  private filled = 0;

  constructor(private readonly chunkSamples: number = LIVE_TRANSCRIBE_CHUNK_SAMPLES) {
    this.buf = new Int16Array(chunkSamples);
  }

  push(samples: Int16Array, emit: (chunk: Int16Array) => void) {
    let offset = 0;
    while (offset < samples.length) {
      const take = Math.min(this.chunkSamples - this.filled, samples.length - offset);
      this.buf.set(samples.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled == this.chunkSamples) {
        emit(this.buf);
        this.buf = new Int16Array(this.chunkSamples);
        this.filled = 0;
      }
    }
  }

  flush(emit: (chunk: Int16Array) => void) {
    if (this.filled > 0) {
      emit(this.buf.subarray(0, this.filled));
      this.buf = new Int16Array(this.chunkSamples);
      this.filled = 0;
    }
  }
}

/** Builds the initial `BidiGenerateContentSetup` payload for Gemini Transcribe Live 1. */
export function buildTranscribeSetupMessage(opts: {
  vocabulary?: readonly string[]
  sourceText?: string
} = {}): Record<string, unknown> {
  const vocab = opts.vocabulary ?? CNC_DICTATION_VOCABULARY;
  const inputAudioTranscription: Record<string, unknown> = {
    mode: 'SMART',
  };
  if (vocab.length > 0) {
    inputAudioTranscription.customVocabulary = [...vocab];
  }
  if (opts.sourceText) {
    inputAudioTranscription.sourceText = opts.sourceText;
  }
  return {
    setup: {
      model: `models/${LIVE_TRANSCRIBE_MODEL}`,
      generationConfig: {
        responseModalities: ['TEXT'],
      },
      inputAudioTranscription,
    },
  };
}

/** Inline AudioWorklet processor that forwards mono Float32 frames to the main thread. */
const WORKLET_PROCESSOR_JS = `
class TouchNcPcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      const copy = new Float32Array(ch.length);
      copy.set(ch);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('touchnc-pcm-capture', TouchNcPcmCapture);
`;

function formatMicError(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  if (name == 'NotAllowedError' || name == 'PermissionDeniedError') {
    return 'Microphone permission denied.';
  }
  if (name == 'NotFoundError' || name == 'DevicesNotFoundError') {
    return 'No microphone found.';
  }
  if (name == 'NotReadableError' || name == 'TrackStartError') {
    return 'Microphone is in use by another application.';
  }
  const msg = err instanceof Error ? err.message : String(err);
  return msg || 'Could not access microphone.';
}

/** Opens the default microphone and streams mono Float32 frames via AudioWorklet (or ScriptProcessor fallback). */
export async function createBrowserAudioCapture(
    onSamples: (samples: Float32Array, sampleRate: number) => void,
): Promise<AudioCaptureHandle> {
  const mediaDevices = typeof navigator != 'undefined' ? navigator.mediaDevices : undefined;
  if (!mediaDevices || typeof mediaDevices.getUserMedia != 'function') {
    throw new Error('Microphone capture is not available in this browser.');
  }
  let stream: MediaStream;
  try {
    stream = await mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    throw new Error(formatMicError(err));
  }

  const AudioCtx = (typeof AudioContext != 'undefined'
      ? AudioContext
      : (typeof window != 'undefined' ? (window as any).webkitAudioContext : undefined)) as typeof AudioContext | undefined;
  if (!AudioCtx) {
    stream.getTracks().forEach(t => t.stop());
    throw new Error('Web Audio API is not available in this browser.');
  }

  let ctx: AudioContext;
  try {
    ctx = new AudioCtx({sampleRate: LIVE_TRANSCRIBE_SAMPLE_RATE});
  } catch {
    ctx = new AudioCtx();
  }
  if (ctx.state == 'suspended' && typeof ctx.resume == 'function') {
    await ctx.resume().catch(() => undefined);
  }

  const source = ctx.createMediaStreamSource(stream);
  const mute = ctx.createGain();
  mute.gain.value = 0;
  mute.connect(ctx.destination);

  let stopped = false;
  let workletNode: AudioWorkletNode | undefined;
  let scriptNode: ScriptProcessorNode | undefined;
  let workletUrl: string | undefined;

  const canWorklet = Boolean(ctx.audioWorklet && typeof AudioWorkletNode != 'undefined' && typeof URL.createObjectURL == 'function');
  if (canWorklet) {
    try {
      const blob = new Blob([WORKLET_PROCESSOR_JS], {type: 'application/javascript'});
      workletUrl = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(workletUrl);
      workletNode = new AudioWorkletNode(ctx, 'touchnc-pcm-capture');
      workletNode.port.onmessage = ev => {
        if (!stopped && ev.data instanceof Float32Array) {
          onSamples(ev.data, ctx.sampleRate);
        }
      };
      source.connect(workletNode);
      workletNode.connect(mute);
    } catch {
      if (workletUrl) {
        URL.revokeObjectURL(workletUrl);
        workletUrl = undefined;
      }
      workletNode = undefined;
    }
  }

  if (!workletNode) {
    scriptNode = ctx.createScriptProcessor(2048, 1, 1);
    scriptNode.onaudioprocess = ev => {
      if (!stopped) {
        const ch = ev.inputBuffer.getChannelData(0);
        onSamples(new Float32Array(ch), ctx.sampleRate);
      }
    };
    source.connect(scriptNode);
    scriptNode.connect(mute);
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      try { workletNode?.disconnect(); } catch { /* ignore */ }
      try { scriptNode?.disconnect(); } catch { /* ignore */ }
      try { source.disconnect(); } catch { /* ignore */ }
      try { mute.disconnect(); } catch { /* ignore */ }
      if (workletUrl) {
        URL.revokeObjectURL(workletUrl);
        workletUrl = undefined;
      }
      stream.getTracks().forEach(t => {
        try { t.stop(); } catch { /* ignore */ }
      });
      void ctx.close().catch(() => undefined);
    },
  };
}

function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder != 'undefined') {
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

async function decodeWsData(data: unknown): Promise<string | undefined> {
  if (typeof data == 'string') return data;
  if (typeof Blob != 'undefined' && data instanceof Blob) {
    if (typeof data.text == 'function') return data.text();
    if (typeof data.arrayBuffer == 'function') return decodeUtf8(new Uint8Array(await data.arrayBuffer()));
  }
  if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) == '[object ArrayBuffer]') {
    return decodeUtf8(new Uint8Array(data as ArrayBuffer));
  }
  if (ArrayBuffer.isView(data)) {
    return decodeUtf8(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return undefined;
}

/**
 * Starts a live streaming dictation session. Resolves once microphone capture has started and
 * the WebSocket connection has been initiated; emits live transcripts via `onTranscript`.
 */
export async function startLiveTranscribe(opts: LiveTranscribeOptions): Promise<LiveTranscribeSession> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new Error('Add a Gemini API key in Preferences to use dictation.');
  }

  const createWs = opts.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as LiveWebSocketLike);
  const createCapture = opts.createAudioCapture ?? createBrowserAudioCapture;
  const connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const stopFlushTimeoutMs = opts.stopFlushTimeoutMs ?? STOP_FLUSH_TIMEOUT_MS;

  let finalText = '';
  let interimText = '';
  let wsOpened = false;
  let setupComplete = false;
  let sawWsError = false;
  let rawMsgCount = 0;
  let stopping = false;
  let closed = false;
  let errored = false;
  let ws: LiveWebSocketLike | undefined;
  let capture: AudioCaptureHandle | undefined;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveStop: ((text: string) => void) | undefined;
  let stopPromise: Promise<string> | undefined;
  const pendingChunks: Int16Array[] = [];
  const chunker = new PcmChunker();

  const currentCombined = () => combineTranscript(finalText, interimText);

  const sendAudioChunk = (chunk: Int16Array) => {
    if (closed || !ws || ws.readyState != WS_OPEN) return;
    if (!setupComplete) {
      if (pendingChunks.length >= MAX_PRE_SETUP_CHUNKS) pendingChunks.shift();
      pendingChunks.push(chunk);
      return;
    }
    ws.send(JSON.stringify({
      realtimeInput: {
        audio: {
          data: pcm16ToBase64(chunk),
          mimeType: `audio/pcm;rate=${LIVE_TRANSCRIBE_SAMPLE_RATE}`,
        },
      },
    }));
  };

  const cleanup = () => {
    clearTimeout(connectTimer);
    clearTimeout(stopTimer);
    connectTimer = undefined;
    stopTimer = undefined;
    capture?.stop();
    capture = undefined;
  };

  const finishStop = () => {
    if (closed) return;
    closed = true;
    cleanup();
    try {
      if (ws && ws.readyState == WS_OPEN) ws.close(1000, 'done');
    } catch { /* ignore */ }
    const text = currentCombined();
    resolveStop?.(text);
    resolveStop = undefined;
    opts.onEnd?.(text);
  };

  const fail = (rawMessage: string) => {
    if (closed || errored) return;
    errored = true;
    closed = true;
    cleanup();
    try {
      if (ws && ws.readyState == WS_OPEN) ws.close(1000, 'error');
    } catch { /* ignore */ }
    const safe = sanitizeTranscribeError(rawMessage, apiKey);
    const text = currentCombined();
    resolveStop?.(text);
    resolveStop = undefined;
    opts.onError(safe);
  };

  // Start microphone capture first so denied permissions never open a WebSocket.
  capture = await createCapture((samples, sampleRate) => {
    if (closed || stopping) return;
    const pcm = downsampleTo16kPcm(samples, sampleRate, LIVE_TRANSCRIBE_SAMPLE_RATE);
    if (pcm.length > 0) {
      chunker.push(pcm, sendAudioChunk);
    }
  });

  try {
    const wsUrl = `${LIVE_TRANSCRIBE_WS_BASE}?key=${encodeURIComponent(apiKey)}`;
    ws = createWs(wsUrl);
    try {
      ws.binaryType = 'arraybuffer';
    } catch { /* ignore read-only stubs */ }
  } catch (err) {
    capture.stop();
    capture = undefined;
    throw new Error(sanitizeTranscribeError(err instanceof Error ? err.message : String(err), apiKey));
  }

  connectTimer = setTimeout(() => {
    if (!setupComplete && !closed) {
      const detail = !wsOpened
          ? 'Timed out opening WebSocket to Gemini Live Transcription (no response from server).'
          : `Timed out waiting for Gemini Live Transcription setup response (msgs=${rawMsgCount}).`;
      console.warn('Live transcribe connect timeout:', {wsOpened, readyState: ws?.readyState, rawMsgCount, sawWsError});
      fail(detail);
    }
  }, connectTimeoutMs);

  let msgQueue = Promise.resolve();

  ws.onopen = () => {
    if (closed || !ws) return;
    wsOpened = true;
    try {
      ws.send(JSON.stringify(buildTranscribeSetupMessage({
        vocabulary: opts.vocabulary,
        sourceText: opts.sourceText,
      })));
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  };

  ws.onmessage = ev => {
    msgQueue = msgQueue.then(async () => {
      if (closed) return;
      rawMsgCount++;
      const raw = await decodeWsData(ev.data);
      if (!raw || closed) return;
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (msg.setupComplete && !setupComplete) {
        setupComplete = true;
        clearTimeout(connectTimer);
        connectTimer = undefined;
        while (pendingChunks.length > 0) {
          sendAudioChunk(pendingChunks.shift()!);
        }
        opts.onReady?.();
        if (stopping && ws && ws.readyState == WS_OPEN) {
          ws.send(JSON.stringify({realtimeInput: {audioStreamEnd: true}}));
        }
      }

      const sc = msg.serverContent;
      if (!sc) return;

      let changed = false;
      if (sc.inputTranscription != undefined) {
        // SMART mode returns the full cumulative finalized transcript: replace, never append.
        finalText = typeof sc.inputTranscription.text == 'string' ? sc.inputTranscription.text : '';
        interimText = '';
        changed = true;
      }
      if (sc.interimInputTranscription != undefined) {
        interimText = typeof sc.interimInputTranscription.text == 'string' ? sc.interimInputTranscription.text : '';
        changed = true;
      }
      if (changed) {
        opts.onTranscript({finalText, interimText, combinedText: currentCombined()});
      }
      if (stopping && (sc.turnComplete || sc.generationComplete)) {
        finishStop();
      }
    }).catch(err => {
      console.warn('Live transcribe message error:', err);
    });
  };

  ws.onerror = () => {
    if (closed) return;
    // Defer failing until onclose arrives with the actual WebSocket close code/reason.
    sawWsError = true;
  };

  ws.onclose = ev => {
    if (closed) return;
    const code = ev?.code ?? 1000;
    const reason = ev?.reason?.trim();
    if (stopping || (setupComplete && code == 1000)) {
      finishStop();
    } else if (code == 1008 && reason && /inactivity/i.test(reason)) {
      // 120 s inactivity timeout: keep whatever was dictated and end cleanly.
      finishStop();
    } else {
      const detail = reason
          || (sawWsError ? `Connection to Gemini Live Transcription failed (code ${code}).` : `WebSocket closed (code ${code}).`);
      fail(detail);
    }
  };

  return {
    stop(): Promise<string> {
      if (closed) return Promise.resolve(currentCombined());
      if (stopPromise) return stopPromise;
      stopping = true;
      clearTimeout(connectTimer);
      connectTimer = undefined;
      capture?.stop();
      capture = undefined;

      if (!ws || ws.readyState != WS_OPEN || !setupComplete) {
        finishStop();
        return Promise.resolve(currentCombined());
      }

      chunker.flush(sendAudioChunk);
      ws.send(JSON.stringify({realtimeInput: {audioStreamEnd: true}}));

      stopPromise = new Promise<string>(resolve => {
        resolveStop = resolve;
        stopTimer = setTimeout(() => finishStop(), stopFlushTimeoutMs);
      });
      return stopPromise;
    },

    abort() {
      if (closed) return;
      stopping = true;
      closed = true;
      cleanup();
      try {
        if (ws && ws.readyState == WS_OPEN) ws.close(1000, 'abort');
      } catch { /* ignore */ }
      resolveStop?.(currentCombined());
      resolveStop = undefined;
    },
  };
}
