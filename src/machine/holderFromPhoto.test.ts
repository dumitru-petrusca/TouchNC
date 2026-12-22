import {
  extractHolderFromPhoto, GEMINI_INTERACTIONS_URL, HOLDER_PHOTO_PROMPT, parseHolderPhotoResponse,
  preparePhotoForGemini,
} from './holderFromPhoto';
import {CAT40_FLANGE_SEGMENTS} from './toolHolders';

describe('holderFromPhoto ([R269])', () => {
  afterEach(() => {
    delete (window as any).touchncCam;
    jest.restoreAllMocks();
  });

  describe('parseHolderPhotoResponse', () => {
    test('[R269] parses raw JSON with cat40 flag, style, and sanitized body segments', () => {
      const res = parseHolderPhotoResponse(JSON.stringify({
        name: '  CAT40 ER16A  ',
        cat40: true,
        style: 'COLLET',
        segments: [
          {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
          {heightMm: 6, bottomDiameterMm: 24, topDiameterMm: 24, finish: 'dark'},
          {heightMm: 26, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
        ],
      }));
      expect(res).toEqual({
        name: 'CAT40 ER16A',
        cat40: true,
        style: 'collet',
        segments: [
          {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
          {heightMm: 6, bottomDiameterMm: 24, topDiameterMm: 24, finish: 'dark'},
          {heightMm: 26, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
        ],
      });
    });

    test('[R269] extracts JSON wrapped in markdown fences and ignores surrounding text', () => {
      const raw = 'Here is the measured toolholder:\n```json\n'
          + JSON.stringify({
            name: 'ER32 Collet Chuck',
            cat40: false,
            style: 'collet',
            segments: [
              {heightMm: 22.5, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'nut'},
              {heightMm: 30, bottomDiameterMm: 46, topDiameterMm: 46, finish: 'steel'},
            ],
          })
          + '\n```\nDone.';
      const res = parseHolderPhotoResponse(raw);
      expect(res.name).toBe('ER32 Collet Chuck');
      expect(res.cat40).toBe(false);
      expect(res.segments).toHaveLength(2);
      expect(res.segments[0]).toEqual({heightMm: 22.5, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'nut'});
    });

    test('[R269] deduplicates exact CAT40_FLANGE_SEGMENTS into cat40=true and body-only segments', () => {
      const body = [
        {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
        {heightMm: 28, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
      ];
      const res = parseHolderPhotoResponse(JSON.stringify({
        name: 'CAT40 ER16',
        cat40: false,
        segments: [...body, ...CAT40_FLANGE_SEGMENTS],
      }));
      expect(res.cat40).toBe(true);
      expect(res.segments).toEqual(body);
    });

    test('[R269] strips approximate trailing CAT40 V-flange when cat40=true', () => {
      const body = [
        {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
        {heightMm: 26, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
      ];
      const res = parseHolderPhotoResponse(JSON.stringify({
        name: 'CAT40 ER16A',
        cat40: true,
        segments: [
          ...body,
          {heightMm: 15.88, bottomDiameterMm: 63.55, topDiameterMm: 63.55, finish: 'steel'},
          {heightMm: 3.2, bottomDiameterMm: 44.45, topDiameterMm: 44.45, finish: 'steel'},
        ],
      }));
      expect(res.cat40).toBe(true);
      expect(res.segments).toEqual(body);
    });

    test('[R269] falls back to default name and drops invalid finish/style cleanly', () => {
      const res = parseHolderPhotoResponse(JSON.stringify({
        name: '   ',
        cat40: false,
        style: 'unknown-style',
        segments: [{heightMm: 20, bottomDiameterMm: 30, topDiameterMm: 30, finish: 'chrome'}],
      }));
      expect(res).toEqual({
        name: 'Photo holder',
        cat40: false,
        segments: [{heightMm: 20, bottomDiameterMm: 30, topDiameterMm: 30}],
      });
    });

    test('[R269] throws clear errors for empty, malformed, or segment-less payloads', () => {
      expect(() => parseHolderPhotoResponse('')).toThrow(/empty/i);
      expect(() => parseHolderPhotoResponse('not json')).toThrow(/parse/i);
      expect(() => parseHolderPhotoResponse('[]')).toThrow(/invalid/i);
      expect(() => parseHolderPhotoResponse(JSON.stringify({name: 'Empty', cat40: true, segments: []}))).toThrow(/valid holder body segments/i);
      expect(() => parseHolderPhotoResponse(JSON.stringify({
        name: 'Bad',
        cat40: false,
        segments: [{heightMm: -5, bottomDiameterMm: 20, topDiameterMm: 20}],
      }))).toThrow(/valid holder body segments/i);
    });
  });

  describe('preparePhotoForGemini', () => {
    test('[R269] encodes JPEG/PNG/WebP bytes with fallback when canvas is unavailable in jsdom', async () => {
      const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'holder.jpg', {type: 'image/jpeg'});
      const res = await preparePhotoForGemini(file);
      expect(res.mimeType).toBe('image/jpeg');
      expect(res.base64).toBe(Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'));
    });

    test('[R269] converts HEIC via Electron touchncCam.convertImageToJpeg when available', async () => {
      const convertImageToJpeg = jest.fn(async () => ({
        ok: true,
        base64: 'CONVERTEDJPEGBASE64',
        mimeType: 'image/jpeg',
      }));
      (window as any).touchncCam = {convertImageToJpeg};

      const file = new File([new Uint8Array([1, 2, 3, 4])], 'er16A.heic', {type: ''});
      const res = await preparePhotoForGemini(file);

      expect(convertImageToJpeg).toHaveBeenCalledTimes(1);
      expect(convertImageToJpeg).toHaveBeenCalledWith({
        bytes: new Uint8Array([1, 2, 3, 4]),
        ext: 'heic',
      });
      expect(res).toEqual({base64: 'CONVERTEDJPEGBASE64', mimeType: 'image/jpeg'});
    });

    test('[R269] falls back to raw image/heic when Electron converter is absent or returns ok=false', async () => {
      (window as any).touchncCam = {
        convertImageToJpeg: jest.fn(async () => ({ok: false})),
      };
      const file = new File([new Uint8Array([9, 8, 7])], 'holder.HEIC', {type: ''});
      const res = await preparePhotoForGemini(file);
      expect(res.mimeType).toBe('image/heic');
      expect(res.base64).toBe(Buffer.from([9, 8, 7]).toString('base64'));
    });

    test('[R269] rejects unsupported file types and empty files', async () => {
      const bad = new File(['hello'], 'notes.txt', {type: 'text/plain'});
      await expect(preparePhotoForGemini(bad)).rejects.toThrow(/unsupported image format/i);

      const empty = new File([], 'empty.png', {type: 'image/png'});
      await expect(preparePhotoForGemini(empty)).rejects.toThrow(/empty/i);
    });
  });

  describe('extractHolderFromPhoto', () => {
    test('[R269] [C5] sends text prompt + image block to v1/interactions and parses model_output', async () => {
      const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
      const fetchMock = jest.fn(async (url: any, init: any): Promise<any> => {
        calls.push({url: String(url), headers: init.headers, body: JSON.parse(init.body)});
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'int_holder_1',
            status: 'completed',
            steps: [
              {
                type: 'model_output',
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    name: 'CAT40 ER16A',
                    cat40: true,
                    style: 'collet',
                    segments: [
                      {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
                      {heightMm: 30, bottomDiameterMm: 30, topDiameterMm: 44.45, finish: 'steel'},
                    ],
                  }),
                }],
              },
            ],
          }),
        };
      }) as any;

      const result = await extractHolderFromPhoto({
        base64: 'AAAABBBB',
        mimeType: 'image/jpeg',
        apiKey: 'AIzaSecretKey999',
        model: 'gemini-4-hydrogen',
        fetchImpl: fetchMock,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(GEMINI_INTERACTIONS_URL);
      expect(calls[0].headers['x-goog-api-key']).toBe('AIzaSecretKey999');
      expect(calls[0].headers['Content-Type']).toBe('application/json');
      expect(calls[0].body.model).toBe('gemini-4-hydrogen');
      expect(calls[0].body.input).toEqual([
        {type: 'text', text: HOLDER_PHOTO_PROMPT},
        {type: 'image', data: 'AAAABBBB', mime_type: 'image/jpeg'},
      ]);
      expect(JSON.stringify(calls[0].body)).not.toContain('AIzaSecretKey999');
      expect(result).toEqual({
        name: 'CAT40 ER16A',
        cat40: true,
        style: 'collet',
        segments: [
          {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
          {heightMm: 30, bottomDiameterMm: 30, topDiameterMm: 44.45, finish: 'steel'},
        ],
      });
    });

    test('[R269] [R100] redacts API key from Gemini error responses and network failures', async () => {
      const secret = 'AIzaSuperSecretKey123';
      const fetchHttpErr = jest.fn(async () => ({
        ok: false,
        status: 400,
        json: async () => ({error: {message: `API key not valid: ${secret}`}}),
      })) as any;

      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: secret,
        model: 'gemini-4-hydrogen',
        fetchImpl: fetchHttpErr,
      })).rejects.toThrow('API key not valid: [REDACTED]');

      const fetchNetErr = jest.fn(async () => {
        throw new Error(`Failed fetch with key ${secret}`);
      }) as any;

      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: secret,
        model: 'gemini-4-hydrogen',
        fetchImpl: fetchNetErr,
      })).rejects.toThrow('Failed fetch with key [REDACTED]');
    });

    test('[R269] rejects missing API key without issuing a network request', async () => {
      const fetchMock = jest.fn() as any;
      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: '   ',
        model: 'gemini-4-hydrogen',
        fetchImpl: fetchMock,
      })).rejects.toThrow(/Gemini API key in Preferences/i);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
