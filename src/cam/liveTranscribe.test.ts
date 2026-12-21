import {
  buildTranscribeSetupMessage,
  CNC_DICTATION_VOCABULARY,
  combineTranscript,
  downsampleTo16kPcm,
  joinDictationPrefix,
  LIVE_TRANSCRIBE_MODEL,
  LIVE_TRANSCRIBE_SAMPLE_RATE,
  LiveWebSocketLike,
  pcm16ToBase64,
  PcmChunker,
  sanitizeTranscribeError,
  startLiveTranscribe,
} from './liveTranscribe';

class FakeWebSocket implements LiveWebSocketLike {
  readyState = 0; // CONNECTING
  binaryType = 'blob';
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: { data: any }) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  onclose: ((ev: { code?: number, reason?: string }) => void) | null = null;
  sent: string[] = [];
  closedWith?: { code?: number, reason?: string };

  constructor(public readonly url: string) {}

  send(data: string) {
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closedWith = {code, reason};
  }

  emitOpen() {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(payload: unknown) {
    const isBinary = payload instanceof ArrayBuffer
        || Object.prototype.toString.call(payload) == '[object ArrayBuffer]'
        || ArrayBuffer.isView(payload);
    const data = typeof payload == 'string' || isBinary
        ? payload
        : JSON.stringify(payload);
    this.onmessage?.({data});
  }

  emitError() {
    this.onerror?.({});
  }

  emitClose(code = 1000, reason = '') {
    this.readyState = 3;
    this.onclose?.({code, reason});
  }
}

const flush = () => new Promise<void>(r => setTimeout(r, 0));

describe('liveTranscribe ([R264], [C5])', () => {
  test('[R264] downsampleTo16kPcm converts 48 kHz and clamps extremes to signed 16-bit PCM', () => {
    // 48 kHz -> 16 kHz averages 3 samples per output frame.
    const input = new Float32Array([0.5, 0.5, 0.5, -1.5, -1.5, -1.5, 1.5, 1.5, 1.5]);
    const pcm = downsampleTo16kPcm(input, 48000, 16000);
    expect(pcm.length).toBe(3);
    expect(pcm[0]).toBe(Math.round(0.5 * 0x7fff));
    expect(pcm[1]).toBe(-32768);
    expect(pcm[2]).toBe(32767);

    // 16 kHz passthrough
    const direct = downsampleTo16kPcm(new Float32Array([0, 0.25, -0.25]), 16000, 16000);
    expect(Array.from(direct)).toEqual([0, Math.round(0.25 * 0x7fff), Math.round(-0.25 * 0x8000)]);
  });

  test('[R264] pcm16ToBase64 packs little-endian signed 16-bit samples', () => {
    const b64 = pcm16ToBase64(new Int16Array([0x0102, -1]));
    const raw = Buffer.from(b64, 'base64');
    // 0x0102 little-endian -> [0x02, 0x01]; -1 -> [0xff, 0xff]
    expect(Array.from(raw)).toEqual([0x02, 0x01, 0xff, 0xff]);
  });

  test('[R264] PcmChunker emits fixed-size chunks and flushes remainder', () => {
    const chunker = new PcmChunker(4);
    const chunks: number[][] = [];
    chunker.push(new Int16Array([1, 2, 3]), c => chunks.push(Array.from(c)));
    expect(chunks).toEqual([]);
    chunker.push(new Int16Array([4, 5, 6, 7, 8, 9]), c => chunks.push(Array.from(c)));
    expect(chunks).toEqual([[1, 2, 3, 4], [5, 6, 7, 8]]);
    chunker.flush(c => chunks.push(Array.from(c)));
    expect(chunks).toEqual([[1, 2, 3, 4], [5, 6, 7, 8], [9]]);
  });

  test('[R264] buildTranscribeSetupMessage configures models/gemini-transcribe-live-1 in SMART mode with CNC vocabulary', () => {
    const msg = buildTranscribeSetupMessage() as any;
    expect(msg.setup.model).toBe(`models/${LIVE_TRANSCRIBE_MODEL}`);
    expect(msg.setup.generationConfig.responseModalities).toEqual(['TEXT']);
    expect(msg.setup.inputAudioTranscription.mode).toBe('SMART');
    expect(msg.setup.inputAudioTranscription.customVocabulary).toEqual([...CNC_DICTATION_VOCABULARY]);
    expect(msg.setup.inputAudioTranscription.customVocabulary).toContain('G54');
    expect(msg.setup.inputAudioTranscription.customVocabulary).toContain('FluidNC');
    expect(msg.setup.inputAudioTranscription.customVocabulary).toContain('ER32');
  });

  test('[R264] combineTranscript and joinDictationPrefix preserve spacing cleanly', () => {
    expect(combineTranscript('', 'hello')).toBe('hello');
    expect(combineTranscript('Hello.', '')).toBe('Hello.');
    expect(combineTranscript('Hello.', 'world')).toBe('Hello. world');
    expect(joinDictationPrefix('', 'Add a pocket')).toBe('Add a pocket');
    expect(joinDictationPrefix('Op 2:', 'change stepdown')).toBe('Op 2: change stepdown');
    expect(joinDictationPrefix('Op 2: ', 'change stepdown')).toBe('Op 2: change stepdown');
    expect(joinDictationPrefix('Op 2:', '')).toBe('Op 2:');
  });

  test('[E217] [R264] streams 16 kHz PCM after setupComplete, replaces cumulative SMART finals, and flushes on stop', async () => {
    let ws!: FakeWebSocket;
    let pushAudio!: (samples: Float32Array, sr: number) => void;
    const stopCapture = jest.fn();
    const updates: Array<{ finalText: string, interimText: string, combinedText: string }> = [];
    const onReady = jest.fn();
    const onEnd = jest.fn();
    const onError = jest.fn();

    const session = await startLiveTranscribe({
      apiKey: 'AIzaSecretKey123',
      onReady,
      onTranscript: u => updates.push(u),
      onEnd,
      onError,
      createWebSocket: url => {
        ws = new FakeWebSocket(url);
        return ws;
      },
      createAudioCapture: async onSamples => {
        pushAudio = onSamples;
        return {stop: stopCapture};
      },
    });

    expect(ws.url).toContain('v1beta.GenerativeService.BidiGenerateContent?key=AIzaSecretKey123');
    expect(ws.binaryType).toBe('arraybuffer');

    // Open socket -> sends setup frame first.
    ws.emitOpen();
    expect(ws.sent.length).toBe(1);
    const setup = JSON.parse(ws.sent[0]);
    expect(setup.setup.model).toBe('models/gemini-transcribe-live-1');
    expect(setup.setup.inputAudioTranscription.mode).toBe('SMART');

    // Audio arriving before setupComplete is buffered, not sent yet.
    pushAudio(new Float32Array(1600).fill(0.25), LIVE_TRANSCRIBE_SAMPLE_RATE);
    expect(ws.sent.length).toBe(1);

    // setupComplete triggers onReady and flushes buffered audio chunk.
    ws.emitMessage({setupComplete: {}});
    await flush();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(ws.sent.length).toBe(2);
    const chunkMsg = JSON.parse(ws.sent[1]);
    expect(chunkMsg.realtimeInput.audio.mimeType).toBe('audio/pcm;rate=16000');
    expect(Buffer.from(chunkMsg.realtimeInput.audio.data, 'base64').byteLength).toBe(3200);

    // Live interim hypothesis updates immediately.
    ws.emitMessage({serverContent: {interimInputTranscription: {text: 'add a pocket'}}});
    await flush();
    expect(updates[updates.length - 1]).toEqual({
      finalText: '',
      interimText: 'add a pocket',
      combinedText: 'add a pocket',
    });

    // Cumulative SMART final replaces buffer (and clears interim).
    ws.emitMessage({serverContent: {inputTranscription: {text: 'Add a pocket.'}}});
    await flush();
    expect(updates[updates.length - 1]).toEqual({
      finalText: 'Add a pocket.',
      interimText: '',
      combinedText: 'Add a pocket.',
    });

    // Second utterance interim appends only for display, then cumulative SMART final replaces all (no duplication).
    ws.emitMessage({serverContent: {interimInputTranscription: {text: 'with 6 mm endmill'}}});
    await flush();
    expect(updates[updates.length - 1].combinedText).toBe('Add a pocket. with 6 mm endmill');

    // ArrayBuffer payload is also decoded cleanly.
    const encoded = Buffer.from(JSON.stringify({
      serverContent: {inputTranscription: {text: 'Add a pocket with a 6 mm endmill.'}},
    }), 'utf8');
    ws.emitMessage(encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
    await flush();
    expect(updates[updates.length - 1]).toEqual({
      finalText: 'Add a pocket with a 6 mm endmill.',
      interimText: '',
      combinedText: 'Add a pocket with a 6 mm endmill.',
    });

    // Stop releases mic, flushes remainder + sends audioStreamEnd, resolves on turnComplete.
    pushAudio(new Float32Array(100).fill(0.1), LIVE_TRANSCRIBE_SAMPLE_RATE);
    const stopP = session.stop();
    expect(stopCapture).toHaveBeenCalledTimes(1);
    const lastSent = JSON.parse(ws.sent[ws.sent.length - 1]);
    expect(lastSent).toEqual({realtimeInput: {audioStreamEnd: true}});

    ws.emitMessage({
      serverContent: {
        inputTranscription: {text: 'Add a pocket with a 6 mm endmill in G54.'},
        turnComplete: true,
      },
    });
    const final = await stopP;
    expect(final).toBe('Add a pocket with a 6 mm endmill in G54.');
    expect(ws.closedWith?.code).toBe(1000);
    expect(onError).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledWith('Add a pocket with a 6 mm endmill in G54.');
  });

  test('[R264] SMART voice-clear (unset inputTranscription.text) clears buffer to empty string', async () => {
    let ws!: FakeWebSocket;
    const updates: string[] = [];
    const session = await startLiveTranscribe({
      apiKey: 'key1',
      onTranscript: u => updates.push(u.combinedText),
      onError: jest.fn(),
      createWebSocket: url => (ws = new FakeWebSocket(url)),
      createAudioCapture: async () => ({stop: jest.fn()}),
    });
    ws.emitOpen();
    ws.emitMessage({setupComplete: {}});
    ws.emitMessage({serverContent: {inputTranscription: {text: 'Some text'}}});
    ws.emitMessage({serverContent: {inputTranscription: {}}});
    await flush();
    expect(updates).toEqual(['Some text', '']);
    session.abort();
  });

  test('[R264] redacts API key from errors and stops mic capture on WebSocket error', async () => {
    expect(sanitizeTranscribeError('Failed wss://host/ws?key=AIzaTopSecret&x=1', 'AIzaTopSecret'))
        .toBe('Failed wss://host/ws?key=[redacted]&x=1');
    expect(sanitizeTranscribeError('Bad token AIzaTopSecret', 'AIzaTopSecret'))
        .toBe('Bad token [redacted]');

    let ws!: FakeWebSocket;
    const stopCapture = jest.fn();
    const onError = jest.fn();
    await startLiveTranscribe({
      apiKey: 'AIzaTopSecret',
      onTranscript: jest.fn(),
      onError,
      createWebSocket: url => (ws = new FakeWebSocket(url)),
      createAudioCapture: async () => ({stop: stopCapture}),
    });
    ws.emitError();
    ws.emitClose(1008, 'Invalid API key AIzaTopSecret');
    expect(stopCapture).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).not.toContain('AIzaTopSecret');
    expect(onError.mock.calls[0][0]).toContain('[redacted]');
  });

  test('[R264] connect timeout distinguishes WebSocket open stall from setup stall', async () => {
    const onError1 = jest.fn();
    await startLiveTranscribe({
      apiKey: 'key1',
      connectTimeoutMs: 20,
      onTranscript: jest.fn(),
      onError: onError1,
      createWebSocket: url => new FakeWebSocket(url),
      createAudioCapture: async () => ({stop: jest.fn()}),
    });
    await new Promise(r => setTimeout(r, 40));
    expect(onError1).toHaveBeenCalledWith(expect.stringContaining('opening WebSocket'));

    let ws2!: FakeWebSocket;
    const onError2 = jest.fn();
    await startLiveTranscribe({
      apiKey: 'key1',
      connectTimeoutMs: 20,
      onTranscript: jest.fn(),
      onError: onError2,
      createWebSocket: url => (ws2 = new FakeWebSocket(url)),
      createAudioCapture: async () => ({stop: jest.fn()}),
    });
    ws2.emitOpen();
    await new Promise(r => setTimeout(r, 40));
    expect(onError2).toHaveBeenCalledWith(expect.stringContaining('setup response'));
  });

  test('[E220] [R264] a short prompt spoken and stopped before socket open is not lost', async () => {
    let ws!: FakeWebSocket;
    let audio!: (samples: Float32Array, rate: number) => void;
    const onLevel = jest.fn();
    const session = await startLiveTranscribe({
      apiKey: 'key', onTranscript: jest.fn(), onLevel, onError: jest.fn(),
      createWebSocket: url => (ws = new FakeWebSocket(url)),
      createAudioCapture: async callback => {
        audio = callback;
        return {stop: () => audio(new Float32Array(480).fill(0.1), 48000)};
      },
    });
    audio(new Float32Array(4800).fill(0.1), 48000);
    expect(onLevel.mock.calls[0][0]).toBeGreaterThan(0);
    const result = session.stop();
    expect(ws.sent).toHaveLength(0);
    ws.emitOpen();
    ws.emitMessage({setupComplete: {}});
    await flush();
    const frames = ws.sent.map(data => JSON.parse(data));
    expect(frames).toHaveLength(4);
    expect(Buffer.from(frames[1].realtimeInput.audio.data, 'base64')).toHaveLength(3200);
    expect(Buffer.from(frames[2].realtimeInput.audio.data, 'base64')).toHaveLength(320);
    expect(frames[3].realtimeInput.audioStreamEnd).toBe(true);
    ws.emitMessage({serverContent: {inputTranscription: {text: 'Bore.'}, generationComplete: true}});
    expect(await result).toBe('Bore.');
  });

  test.each([[undefined, 'No audio frames'], [0, 'No microphone signal'], [0.1, 'no speech recognized']] as const)(
      '[R264] empty draft with amplitude %s reports %s', async (amplitude, reason) => {
        let ws!: FakeWebSocket;
        let audio!: (samples: Float32Array, rate: number) => void;
        const onError = jest.fn();
        const session = await startLiveTranscribe({
          apiKey: 'test', onTranscript: jest.fn(), onError, stopFlushTimeoutMs: 10,
          createWebSocket: url => (ws = new FakeWebSocket(url)),
          createAudioCapture: async callback => { audio = callback; return {stop: jest.fn()}; },
        });
        ws.emitOpen();
        ws.emitMessage({setupComplete: {}});
        await flush();
        if (amplitude != undefined) audio(new Float32Array(1600).fill(amplitude), 16000);
        await session.stop();
        expect(onError).toHaveBeenCalledWith(expect.stringContaining(reason));
        expect(ws.readyState).toBe(3);
      });

  test('[R264] mic capture failure rejects without opening a WebSocket', async () => {
    const createWs = jest.fn();
    await expect(startLiveTranscribe({
      apiKey: 'key1',
      onTranscript: jest.fn(),
      onError: jest.fn(),
      createWebSocket: createWs,
      createAudioCapture: async () => {
        throw new Error('Microphone permission denied.');
      },
    })).rejects.toThrow('Microphone permission denied.');
    expect(createWs).not.toHaveBeenCalled();
  });
});
