import {test, expect, PREFERENCES, reloadUI} from './fixtures';

// Use a synthetic input stream and a test socket. Web Audio, the level meter, resampling and
// PCM encoding run in the packaged app. Never open the host's microphone or call Gemini.
test('[F5] [E220] [R265] [R264] test and dictate from a selected microphone', async ({ui, sim}) => {
  sim.writeFile('localfs', 'touchnc.json', JSON.stringify({...PREFERENCES, 'Gemini API Key': 'test'}));
  // Playwright installs WebSocket routing at document creation, before any app scripts.
  let connections = 0;
  let signal = false;
  await ui.routeWebSocket(/^wss:\/\/generativelanguage\.googleapis\.com\//, ws => {
    connections++;
    ws.onMessage(data => {
      const message = JSON.parse(data.toString());
      if (message.setup) ws.send(JSON.stringify({setupComplete: {}}));
      const audio = message.realtimeInput?.audio;
      if (audio && !signal && Buffer.from(audio.data, 'base64').some(x => x !== 0)) {
        signal = true;
        expect(audio.mimeType).toBe('audio/pcm;rate=16000');
        ws.send(JSON.stringify({serverContent: {interimInputTranscription: {text: 'add a bore'}}}));
      }
      if (message.realtimeInput?.audioStreamEnd) {
        ws.send(JSON.stringify({serverContent: {inputTranscription: {text: 'Add a bore.'}, turnComplete: true}}));
      }
    });
  });
  await reloadUI(ui);
  await ui.evaluate(() => {
    const audio = new AudioContext();
    const calls: string[] = [];
    const tracks: MediaStreamTrack[] = [];
    Object.assign(window, {micState: () => ({calls, tracks: tracks.map(t => t.readyState)})});
    const devices = navigator.mediaDevices;
    Object.assign(devices, {
      enumerateDevices: async () => tracks.length ? [
        {kind: 'audioinput', deviceId: 'default', label: 'Default'},
        {kind: 'audioinput', deviceId: 'usb', label: 'USB mic'},
        {kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker'},
      ] : [],
      getUserMedia: async ({audio: constraints}: MediaStreamConstraints) => {
        const id = (constraints as any)?.deviceId?.exact || '';
        calls.push(id);
        await audio.resume();
        const sink = audio.createMediaStreamDestination();
        const track = sink.stream.getAudioTracks()[0];
        tracks.push(track);
        // Only the selected USB microphone has a signal.
        if (id == 'usb') {
          const tone = audio.createOscillator();
          tone.connect(sink);
          tone.start();
        }
        return sink.stream;
      },
    });
  });
  const state = () => ui.evaluate(() => (window as any).micState());
  await ui.locator('#Preferences').click();
  const select = ui.getByLabel('Microphone', {exact: true});
  await expect(select).toHaveValue('');
  expect((await state()).calls).toEqual([]);
  const testMic = ui.locator('#mic-test');
  await testMic.click();
  await expect(select.locator('option')).toHaveCount(2);
  await select.selectOption({label: 'USB mic'});
  await expect(testMic).toHaveText('Test');
  await testMic.click();
  await expect.poll(() => ui.locator('#mic-level').evaluate(el => (el as HTMLMeterElement).value)).toBeGreaterThan(0);
  expect(connections).toBe(0);
  await ui.locator('#CAM').click();
  expect((await state()).tracks).toEqual(['ended', 'ended']);
  const mic = ui.locator('#cam-chat-mic');
  await mic.click();
  await expect(ui.locator('#cam-chat-input')).toHaveValue('add a bore');
  await mic.click();
  await expect(ui.locator('#cam-chat-input')).toHaveValue('Add a bore.');
  expect(await state()).toEqual({calls: ['', 'usb', 'usb'], tracks: ['ended', 'ended', 'ended']});
  await ui.locator('#Preferences').click();
  await expect(select).toHaveValue('usb');
  await select.selectOption('');
  await testMic.click();
  await expect(ui.locator('#mic-status')).toContainText('No input signal');
  await testMic.click();
  expect((await state()).tracks.at(-1)).toBe('ended');
});
