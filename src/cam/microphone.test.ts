import {
  createBrowserAudioCapture, inputLevel, microphoneId, NO_FRAMES, NO_SIGNAL, selectMicrophone,
} from './microphone';

interface MockTrack {
  label: string
  readyState: 'live' | 'ended'
  stop: jest.Mock
  onended: (() => void) | null
}

function makeMockAudioEnv(opts?: {
  sampleRate?: number
  state?: 'running' | 'suspended'
  resumeReject?: boolean
  closeReject?: boolean
  workletSupported?: boolean
  addModuleError?: Error
  trackLabel?: string
  trackReadyState?: 'live' | 'ended'
  noTracks?: boolean
  getUserMediaImpl?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
}) {
  const sampleRate = opts?.sampleRate ?? 16000;
  const track: MockTrack = {
    label: opts?.trackLabel ?? 'USB Mic',
    readyState: opts?.trackReadyState ?? 'live',
    stop: jest.fn(),
    onended: null,
  };
  const stream = {
    getTracks: jest.fn(() => (opts?.noTracks ? [] : [track])),
    getAudioTracks: jest.fn(() => (opts?.noTracks ? [] : [track])),
  } as unknown as MediaStream;

  const getUserMedia = jest.fn(opts?.getUserMediaImpl ?? (async () => stream));
  const sourceNode = {connect: jest.fn(), disconnect: jest.fn()};
  const scriptNode = {
    connect: jest.fn(),
    disconnect: jest.fn(),
    onaudioprocess: null as ((e: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null,
  };
  const addModule = jest.fn(async () => {
    if (opts?.addModuleError) throw opts.addModuleError;
  });
  const resume = jest.fn(() => (opts?.resumeReject ? Promise.reject(new Error('resume failed')) : Promise.resolve()));
  const close = jest.fn(() => (opts?.closeReject ? Promise.reject(new Error('close failed')) : Promise.resolve()));

  let workletInstance: {
    port: { onmessage: ((e: { data: Float32Array }) => void) | null }
    onprocessorerror: (() => void) | null
    connect: jest.Mock
    disconnect: jest.Mock
  } | undefined;

  class MockAudioContext {
    sampleRate = sampleRate;
    state = opts?.state ?? 'running';
    destination = {};
    audioWorklet = opts?.workletSupported === false ? undefined : {addModule};
    resume = resume;
    close = close;
    createMediaStreamSource = jest.fn(() => sourceNode);
    createScriptProcessor = jest.fn(() => scriptNode);
  }

  class MockAudioWorkletNode {
    port: { onmessage: ((e: { data: Float32Array }) => void) | null } = {onmessage: null};
    onprocessorerror: (() => void) | null = null;
    connect = jest.fn();
    disconnect = jest.fn();
    constructor(_ctx: unknown, _name: string, _options?: unknown) {
      workletInstance = this;
    }
  }

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {getUserMedia},
  });
  (globalThis as any).AudioContext = MockAudioContext;
  if (opts?.workletSupported === false) {
    delete (globalThis as any).AudioWorkletNode;
  } else {
    (globalThis as any).AudioWorkletNode = MockAudioWorkletNode;
  }
  const createObjectURL = jest.fn(() => 'blob:mock-worklet');
  const revokeObjectURL = jest.fn();
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;

  return {
    track,
    stream,
    getUserMedia,
    sourceNode,
    scriptNode,
    addModule,
    resume,
    close,
    createObjectURL,
    revokeObjectURL,
    get workletNode() { return workletInstance; },
  };
}

describe('microphone selection and audio capture (microphone.ts)', () => {
  const origAudioContext = (globalThis as any).AudioContext;
  const origWorkletNode = (globalThis as any).AudioWorkletNode;
  const origMediaDevices = navigator.mediaDevices;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    localStorage.clear();
    selectMicrophone('');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    (globalThis as any).AudioContext = origAudioContext;
    (globalThis as any).AudioWorkletNode = origWorkletNode;
    Object.defineProperty(navigator, 'mediaDevices', {configurable: true, value: origMediaDevices});
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  test('[R265] persists microphone ID in localStorage and falls back to session memory on storage errors', () => {
    expect(microphoneId()).toBe('');
    selectMicrophone('mic-usb-1');
    expect(microphoneId()).toBe('mic-usb-1');
    expect(localStorage.getItem('touchnc.microphone')).toBe('mic-usb-1');

    selectMicrophone('');
    expect(microphoneId()).toBe('');
    expect(localStorage.getItem('touchnc.microphone')).toBeNull();

    // Storage throws on setItem: retains choice for the current session
    const setSpy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded');
    });
    selectMicrophone('mic-temp');
    expect(microphoneId()).toBe('mic-temp');
    setSpy.mockRestore();

    // Subsequent successful write clears session fallback and reads from localStorage
    selectMicrophone('');
    expect(microphoneId()).toBe('');

    // Storage throws on getItem: returns empty string safely
    const getSpy = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(microphoneId()).toBe('');
    getSpy.mockRestore();
  });

  test('[R264] inputLevel maps RMS amplitude onto the -60..0 dBFS normalized range', () => {
    expect(inputLevel(new Float32Array(0))).toBe(0);
    expect(inputLevel(new Float32Array(128))).toBe(0);
    expect(inputLevel(new Float32Array([1, -1, 1, -1]))).toBeCloseTo(1, 5);
    expect(inputLevel(new Float32Array([2, 2]))).toBe(1);
    expect(inputLevel(new Float32Array([0.1, 0.1, 0.1, 0.1]))).toBeCloseTo(2 / 3, 5);
    expect(inputLevel(new Float32Array([1e-4, 1e-4]))).toBe(0);
    expect(NO_SIGNAL).toMatch(/Preferences/);
    expect(NO_FRAMES).toMatch(/audio frames/i);
  });

  test('[R264] [R265] captures 100 ms mono PCM blocks via AudioWorkletNode, reports levels, and flushes on stop', async () => {
    selectMicrophone('mic-1');
    const env = makeMockAudioEnv({sampleRate: 1000, state: 'suspended', resumeReject: true, closeReject: true, trackLabel: 'Desk Mic'});
    const blocks: Float32Array[] = [];
    const rates: number[] = [];
    const levels: number[] = [];
    const errors: string[] = [];

    const handle = await createBrowserAudioCapture(
        (samples, rate) => {
          blocks.push(new Float32Array(samples));
          rates.push(rate);
        },
        {onLevel: l => levels.push(l), onError: e => errors.push(e)},
    );

    expect(handle.label).toBe('Desk Mic');
    expect(env.resume).toHaveBeenCalledTimes(1);
    expect(env.getUserMedia).toHaveBeenCalledWith({
      audio: {
        deviceId: {exact: 'mic-1'},
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: true,
      },
    });
    expect(env.createObjectURL).toHaveBeenCalledTimes(1);
    expect(env.addModule).toHaveBeenCalledWith('blob:mock-worklet');
    expect(env.revokeObjectURL).toHaveBeenCalledWith('blob:mock-worklet');
    expect(env.workletNode).toBeDefined();
    expect(env.sourceNode.connect).toHaveBeenCalledWith(env.workletNode);

    // Block size at 1000 Hz is 100 samples; feed 60 + 190 -> 2 full blocks + 50 leftover
    const c1 = new Float32Array(60).fill(0.5);
    const c2 = new Float32Array(190).fill(0.25);
    env.workletNode!.port.onmessage!({data: c1});
    expect(blocks).toHaveLength(0);
    env.workletNode!.port.onmessage!({data: c2});
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toHaveLength(100);
    expect(blocks[0][0]).toBeCloseTo(0.5);
    expect(blocks[0][60]).toBeCloseTo(0.25);
    expect(blocks[1]).toHaveLength(100);
    expect(rates).toEqual([1000, 1000]);
    expect(levels).toHaveLength(2);
    expect(levels[0]).toBeGreaterThan(0.5);

    // Stop flushes remaining 50 samples and tears down graph idempotently
    handle.stop();
    expect(blocks).toHaveLength(3);
    expect(blocks[2]).toHaveLength(50);
    expect(env.track.stop).toHaveBeenCalledTimes(1);
    expect(env.sourceNode.disconnect).toHaveBeenCalledTimes(1);
    expect(env.workletNode!.disconnect).toHaveBeenCalledTimes(1);
    expect(env.close).toHaveBeenCalledTimes(1);

    // Further messages and second stop() are ignored
    env.workletNode!.port.onmessage!({data: new Float32Array(100).fill(1)});
    handle.stop();
    expect(blocks).toHaveLength(3);
    expect(errors).toEqual([]);
  });

  test('[R264] falls back to ScriptProcessorNode when AudioWorklet fails or is unavailable', async () => {
    const env = makeMockAudioEnv({sampleRate: 1000, addModuleError: new Error('file:// blocked')});
    const samples: Float32Array[] = [];
    const handle = await createBrowserAudioCapture(
        s => samples.push(new Float32Array(s)),
        {onError: jest.fn()},
    );

    expect(env.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(env.scriptNode.onaudioprocess).not.toBeNull();
    expect(env.sourceNode.connect).toHaveBeenCalledWith(env.scriptNode);

    env.scriptNode.onaudioprocess!({
      inputBuffer: {getChannelData: () => new Float32Array(100).fill(0.4)},
    });
    expect(samples).toHaveLength(1);
    expect(samples[0][0]).toBeCloseTo(0.4);
    handle.stop();

    // Also when AudioWorkletNode is completely absent
    const env2 = makeMockAudioEnv({sampleRate: 1000, workletSupported: false});
    const handle2 = await createBrowserAudioCapture(() => undefined, {onError: jest.fn()});
    expect(env2.scriptNode.onaudioprocess).not.toBeNull();
    handle2.stop();
  });

  test('[R264] watchdog reports NO_FRAMES after 3s without a full block and resets on audio', async () => {
    jest.useFakeTimers();
    const env = makeMockAudioEnv({sampleRate: 1000});
    const onError = jest.fn();
    const handle = await createBrowserAudioCapture(() => undefined, {onError});

    // Advance 2s, receive a block (resets watchdog), advance another 2s -> still healthy
    jest.advanceTimersByTime(2000);
    expect(onError).not.toHaveBeenCalled();
    env.workletNode!.port.onmessage!({data: new Float32Array(100).fill(0.1)});
    jest.advanceTimersByTime(2000);
    expect(onError).not.toHaveBeenCalled();

    // Advance 1s more (3s since last block) -> fails with NO_FRAMES
    jest.advanceTimersByTime(1000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(NO_FRAMES);
    expect(env.track.stop).toHaveBeenCalledTimes(1);
    handle.stop();
  });

  test('[R264] handles processor error, track disconnect, and AbortSignal cancellation', async () => {
    const env = makeMockAudioEnv({sampleRate: 1000});
    const onError = jest.fn();
    await createBrowserAudioCapture(() => undefined, {onError});
    env.workletNode!.onprocessorerror!();
    expect(onError).toHaveBeenCalledWith(NO_FRAMES);
    // Calling track.onended after already stopped does not duplicate onError
    env.track.onended!();
    expect(onError).toHaveBeenCalledTimes(1);

    // Track disconnect during active capture
    const env2 = makeMockAudioEnv({sampleRate: 1000});
    const onError2 = jest.fn();
    await createBrowserAudioCapture(() => undefined, {onError: onError2});
    env2.track.onended!();
    expect(onError2).toHaveBeenCalledWith('Microphone disconnected.');

    // AbortSignal stops active capture without flushing partial samples
    const env3 = makeMockAudioEnv({sampleRate: 1000});
    const flushed = jest.fn();
    const ac = new AbortController();
    await createBrowserAudioCapture(flushed, {signal: ac.signal, onError: jest.fn()});
    env3.workletNode!.port.onmessage!({data: new Float32Array(40).fill(0.5)});
    ac.abort();
    expect(flushed).not.toHaveBeenCalled();
    expect(env3.track.stop).toHaveBeenCalledTimes(1);
  });

  test('[R264] rejects pre-aborted signal, abort during getUserMedia/addModule, missing API, and ended tracks', async () => {
    // Missing navigator.mediaDevices
    Object.defineProperty(navigator, 'mediaDevices', {configurable: true, value: undefined});
    await expect(createBrowserAudioCapture(() => undefined, {onError: jest.fn()}))
        .rejects.toThrow(/Electron, HTTPS or localhost/);

    // Pre-aborted signal
    makeMockAudioEnv();
    const pre = new AbortController();
    pre.abort();
    await expect(createBrowserAudioCapture(() => undefined, {signal: pre.signal, onError: jest.fn()}))
        .rejects.toThrow();

    // Aborted while getUserMedia is pending
    let resolveGum!: (s: MediaStream) => void;
    const ac1 = new AbortController();
    const env1 = makeMockAudioEnv({
      getUserMediaImpl: () => new Promise<MediaStream>(res => { resolveGum = res; }),
    });
    const p1 = createBrowserAudioCapture(() => undefined, {signal: ac1.signal, onError: jest.fn()});
    ac1.abort();
    resolveGum(env1.stream);
    await expect(p1).rejects.toMatchObject({name: 'AbortError'});
    expect(env1.track.stop).toHaveBeenCalled();

    // Aborted while audioWorklet.addModule is pending
    const ac2 = new AbortController();
    const env2 = makeMockAudioEnv();
    env2.addModule.mockImplementationOnce(async () => { ac2.abort(); });
    await expect(createBrowserAudioCapture(() => undefined, {signal: ac2.signal, onError: jest.fn()}))
        .rejects.toMatchObject({name: 'AbortError'});

    // Missing or already-ended audio track
    makeMockAudioEnv({noTracks: true});
    await expect(createBrowserAudioCapture(() => undefined, {onError: jest.fn()}))
        .rejects.toThrow('Microphone disconnected.');

    makeMockAudioEnv({trackReadyState: 'ended'});
    await expect(createBrowserAudioCapture(() => undefined, {onError: jest.fn()}))
        .rejects.toThrow('Microphone disconnected.');
  });

  test('[R264] [R265] maps getUserMedia DOMExceptions and unknown errors to clear messages', async () => {
    const cases: Array<{ err: unknown, micId: string, expected: RegExp }> = [
      {err: new DOMException('nope', 'NotAllowedError'), micId: '', expected: /permission denied/i},
      {err: new DOMException('nope', 'PermissionDeniedError'), micId: '', expected: /permission denied/i},
      {err: new DOMException('gone', 'OverconstrainedError'), micId: 'mic-9', expected: /Selected microphone unavailable/},
      {err: new DOMException('gone', 'NotFoundError'), micId: '', expected: /No microphone found/},
      {err: new DOMException('gone', 'DevicesNotFoundError'), micId: 'mic-9', expected: /Selected microphone unavailable/},
      {err: new DOMException('busy', 'NotReadableError'), micId: '', expected: /Cannot read the microphone/},
      {err: new DOMException('busy', 'TrackStartError'), micId: '', expected: /Cannot read the microphone/},
      {err: new Error('Custom failure'), micId: '', expected: /Custom failure/},
      {err: 'opaque string error', micId: '', expected: /Could not access microphone/},
    ];

    for (const c of cases) {
      selectMicrophone(c.micId);
      makeMockAudioEnv({getUserMediaImpl: async () => { throw c.err; }});
      await expect(createBrowserAudioCapture(() => undefined, {onError: jest.fn()}))
          .rejects.toThrow(c.expected);
    }
  });
});
