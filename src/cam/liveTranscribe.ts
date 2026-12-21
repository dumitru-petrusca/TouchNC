import {AudioCaptureHandle, createBrowserAudioCapture, NO_FRAMES, NO_SIGNAL, inputLevel} from './microphone';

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
const MAX_PRE_SETUP_CHUNKS = 150;  // up to the 15 s connection timeout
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

export interface LiveTranscribeOptions {
  apiKey: string
  vocabulary?: readonly string[]
  sourceText?: string
  signal?: AbortSignal
  onLevel?: (level: number) => void
  onReady?: () => void
  onTranscript: (update: LiveTranscriptUpdate) => void
  onEnd?: (finalText: string) => void
  onError: (message: string) => void
  /** Injectable WebSocket factory for unit tests. */
  createWebSocket?: (url: string) => LiveWebSocketLike
  /** Injectable microphone capture factory for unit tests. */
  createAudioCapture?: typeof createBrowserAudioCapture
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
  let gotSamples = false;
  let gotSignal = false;
  let gotText = false;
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
    if (closed || !ws) return;
    if (!setupComplete) {
      if (pendingChunks.length >= MAX_PRE_SETUP_CHUNKS) pendingChunks.shift();
      pendingChunks.push(chunk);
      return;
    }
    if (ws.readyState != WS_OPEN) return;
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
    if (!gotText) {
      fail(!gotSamples ? NO_FRAMES : !gotSignal ? NO_SIGNAL : 'Audio received, but no speech recognized. Try again.');
      return;
    }
    closed = true;
    cleanup();
    try {
      if (ws && ws.readyState <= WS_OPEN) ws.close(1000, 'done');
    } catch { /* ignore */ }
    const text = currentCombined();
    resolveStop?.(text);
    resolveStop = undefined;
    opts.onEnd?.(text);
  };

  const fail = (rawMessage: string) => {
    if (closed) return;
    closed = true;
    cleanup();
    try {
      if (ws && ws.readyState <= WS_OPEN) ws.close(1000, 'error');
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
    gotSamples ||= samples.length > 0;
    const level = inputLevel(samples);
    gotSignal ||= level > 0;
    opts.onLevel?.(level);
    const pcm = downsampleTo16kPcm(samples, sampleRate, LIVE_TRANSCRIBE_SAMPLE_RATE);
    if (pcm.length > 0) {
      chunker.push(pcm, sendAudioChunk);
    }
  }, {signal: opts.signal, onError: fail});
  if (opts.signal?.aborted || closed) {
    capture.stop();
    throw new DOMException('Cancelled', 'AbortError');
  }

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
        if (!stopping) opts.onReady?.();
        if (stopping && ws && ws.readyState == WS_OPEN) {
          stopTimer = setTimeout(finishStop, stopFlushTimeoutMs);
          ws.send(JSON.stringify({realtimeInput: {audioStreamEnd: true}}));
        }
      }

      if (msg.error) {
        fail(msg.error.message || 'Gemini could not transcribe audio.');
        return;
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
        gotText ||= !!currentCombined();
        opts.onTranscript({finalText, interimText, combinedText: currentCombined()});
      }
      if (stopping && (sc.turnComplete || sc.generationComplete)) {
        finishStop();
      }
    }).catch(() => fail('Could not process the Gemini transcription response.'));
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
    if (setupComplete && code == 1000) {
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
      // Capture delivers a partial final block synchronously on stop.
      capture?.stop();
      capture = undefined;
      stopping = true;
      chunker.flush(sendAudioChunk);
      if (!gotSignal && !gotText) {
        finishStop();
        return Promise.resolve(currentCombined());
      }
      stopPromise = new Promise<string>(resolve => {
        resolveStop = resolve;
        if (setupComplete) stopTimer = setTimeout(finishStop, stopFlushTimeoutMs);
      });
      // A short utterance can finish before setupComplete. The setup handler drains
      // the queued audio and sends the end marker in that case.
      if (setupComplete && ws?.readyState == WS_OPEN) {
        ws.send(JSON.stringify({realtimeInput: {audioStreamEnd: true}}));
      }
      return stopPromise;
    },

    abort() {
      if (closed) return;
      stopping = true;
      closed = true;
      cleanup();
      try {
        if (ws && ws.readyState <= WS_OPEN) ws.close(1000, 'abort');
      } catch { /* ignore */ }
      resolveStop?.(currentCombined());
      resolveStop = undefined;
    },
  };
}
