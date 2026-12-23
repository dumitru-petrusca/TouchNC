import {
  extractHolderFromPhoto, GEMINI_INTERACTIONS_URL, HOLDER_PHOTO_PROMPT, parseHolderPhotoResponse,
  preparePhotoForGemini,
} from './holderFromPhoto';
import {CAT40_FLANGE_SEGMENTS, FLANGE_SPECS, LEGACY_FLANGE_SEGMENTS} from './toolHolders';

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
        flange: 'CAT40',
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
      expect(res.flange).toBeUndefined();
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
      expect(res.flange).toBe('CAT40');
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
      expect(res.flange).toBe('CAT40');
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

    test('[R269] extracts raw JSON embedded in prose without fences and handles edge cases in CAT40 flange stripping', () => {
      const prose = 'Measured profile: {"name":"Weldon","cat40":true,"style":"weldon","segments":[{"heightMm":40,"bottomDiameterMm":38,"topDiameterMm":38}]} thanks!';
      const single = parseHolderPhotoResponse(prose);
      expect(single).toEqual({
        name: 'Weldon',
        flange: 'CAT40',
        style: 'weldon',
        segments: [{heightMm: 40, bottomDiameterMm: 38, topDiameterMm: 38}],
      });

      // Multi-segment trailing V-flange without gauge neck is stripped
      const multiFlange = parseHolderPhotoResponse(JSON.stringify({
        name: 'CAT40 Chuck',
        cat40: true,
        segments: [
          {heightMm: 20, bottomDiameterMm: 34, topDiameterMm: 34, finish: 'nut'},
          {heightMm: 6, bottomDiameterMm: 63.55, topDiameterMm: 63.55, finish: 'steel'},
          {heightMm: 4, bottomDiameterMm: 56, topDiameterMm: 63.55, finish: 'steel'},
          {heightMm: 6, bottomDiameterMm: 63.55, topDiameterMm: 63.55, finish: 'steel'},
        ],
      }));
      expect(multiFlange.segments).toEqual([{heightMm: 20, bottomDiameterMm: 34, topDiameterMm: 34, finish: 'nut'}]);

      // Wide segment with height < 12 mm is NOT stripped as a CAT40 flange
      const shortCollar = parseHolderPhotoResponse(JSON.stringify({
        name: 'Short collar',
        cat40: true,
        segments: [
          {heightMm: 20, bottomDiameterMm: 30, topDiameterMm: 30},
          {heightMm: 8, bottomDiameterMm: 63.55, topDiameterMm: 63.55},
        ],
      }));
      expect(shortCollar.segments).toHaveLength(2);
    });
  });

  describe('flange types ([R287])', () => {
    const body = [
      {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
      {heightMm: 5, bottomDiameterMm: 24, topDiameterMm: 24, finish: 'dark'},
      {heightMm: 24, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
    ];
    // A BT40 response like the one seen in the field: flange drawn as stacked Ø63 segments with a groove
    const bt40Stack = [
      {heightMm: 8, bottomDiameterMm: 63, topDiameterMm: 63, finish: 'steel'},
      {heightMm: 3, bottomDiameterMm: 63, topDiameterMm: 56, finish: 'steel'},
      {heightMm: 3, bottomDiameterMm: 56, topDiameterMm: 56, finish: 'steel'},
      {heightMm: 3, bottomDiameterMm: 56, topDiameterMm: 63, finish: 'steel'},
      {heightMm: 8, bottomDiameterMm: 63, topDiameterMm: 63, finish: 'steel'},
      {heightMm: 2, bottomDiameterMm: 44.45, topDiameterMm: 44.45, finish: 'steel'},
    ];

    test('[E260] [R269] [R287] strips a BT40 flange returned as stacked Ø63 segments and sets flange BT40', () => {
      for (const extra of [{}, {flange: 'none'}, {cat40: false}]) {
        const res = parseHolderPhotoResponse(JSON.stringify({
          name: 'ER16 collet chuck', style: 'collet', ...extra, segments: [...body, ...bt40Stack],
        }));
        expect(res.flange).toBe('BT40');
        expect(res.segments).toEqual(body);
      }
      // The same stack 15.9 mm thick reads as CAT40
      const cat = parseHolderPhotoResponse(JSON.stringify({
        name: 'Holder', segments: [...body,
          {heightMm: 4, bottomDiameterMm: 63.5, topDiameterMm: 63.5},
          {heightMm: 3.6, bottomDiameterMm: 63.5, topDiameterMm: 56.25},
          {heightMm: 2, bottomDiameterMm: 56.25, topDiameterMm: 56.25},
          {heightMm: 3.6, bottomDiameterMm: 56.25, topDiameterMm: 63.5},
          {heightMm: 2.7, bottomDiameterMm: 63.5, topDiameterMm: 63.5},
        ],
      }));
      expect(cat.flange).toBe('CAT40');
      expect(cat.segments).toEqual(body);
    });

    test('[R269] [R287] strips standard-depth BT grooves (Ø53 / Ø38) and exact legacy or standard stacks', () => {
      for (const f of ['BT40', 'BT30'] as const) {
        const s = FLANGE_SPECS[f];
        // Gemini's approximation of the real flange: lands, deep 60° groove to the standard bottom Ø, neck
        const approx = [
          {heightMm: 5, bottomDiameterMm: s.flangeDiameterMm, topDiameterMm: s.flangeDiameterMm},
          {heightMm: 3, bottomDiameterMm: s.flangeDiameterMm, topDiameterMm: s.grooveBottomDiameterMm},
          {heightMm: s.grooveFlatMm, bottomDiameterMm: s.grooveBottomDiameterMm, topDiameterMm: s.grooveBottomDiameterMm},
          {heightMm: 3, bottomDiameterMm: s.grooveBottomDiameterMm, topDiameterMm: s.flangeDiameterMm},
          {heightMm: s.flangeThicknessMm - 11 - s.grooveFlatMm, bottomDiameterMm: s.flangeDiameterMm, topDiameterMm: s.flangeDiameterMm},
          {heightMm: 2, bottomDiameterMm: s.gaugeDiameterMm, topDiameterMm: s.gaugeDiameterMm},
        ];
        const bodyF = f == 'BT30' ? body.map(b => ({...b, topDiameterMm: Math.min(b.topDiameterMm, 31.75)})) : body;
        const res = parseHolderPhotoResponse(JSON.stringify({name: 'Chuck', segments: [...bodyF, ...approx]}));
        expect([f, res.flange]).toEqual([f, f]);
        expect(res.segments).toEqual(bodyF);
      }
      for (const stack of [LEGACY_FLANGE_SEGMENTS.BT40, FLANGE_SPECS.BT40.segments]) {
        const res = parseHolderPhotoResponse(JSON.stringify({name: 'Chuck', segments: [...body, ...stack]}));
        expect(res).toMatchObject({flange: 'BT40', segments: body});
      }
    });

    test('[E260] [R269] [R287] reads the flange enum, legacy cat40 flag, or a type named in the holder name', () => {
      expect(parseHolderPhotoResponse(JSON.stringify({name: 'A', flange: 'bt-30', segments: body})).flange).toBe('BT30');
      expect(parseHolderPhotoResponse(JSON.stringify({name: 'A', flange: 'CAT30', segments: body})).flange).toBe('CAT30');
      expect(parseHolderPhotoResponse(JSON.stringify({name: 'A', cat40: true, segments: body})).flange).toBe('CAT40');
      expect(parseHolderPhotoResponse(JSON.stringify({name: 'BT40 ER16', segments: body})).flange).toBe('BT40');
      expect(parseHolderPhotoResponse(JSON.stringify({name: 'BT40 ER16', flange: 'none', segments: body})).flange).toBeUndefined();
      // Declared BT40 with a stack lacking a groove is still stripped; an ER25 Ø46 body is never a CAT30 flange
      const declared = parseHolderPhotoResponse(JSON.stringify({name: 'A', flange: 'BT40', segments: [...body,
        {heightMm: 25, bottomDiameterMm: 63, topDiameterMm: 63}]}));
      expect(declared).toMatchObject({flange: 'BT40', segments: body});
      const er25 = parseHolderPhotoResponse(JSON.stringify({name: 'ER25', segments: [
        {heightMm: 20, bottomDiameterMm: 42, topDiameterMm: 42}, {heightMm: 6, bottomDiameterMm: 36, topDiameterMm: 46},
        {heightMm: 15, bottomDiameterMm: 46, topDiameterMm: 46}]}));
      expect(er25.flange).toBeUndefined();
      expect(er25.segments).toHaveLength(3);
      expect(HOLDER_PHOTO_PROMPT).toContain('"flange": "CAT40" | "BT40" | "CAT30" | "BT30" | "none"');
      expect(HOLDER_PHOTO_PROMPT).toMatch(/orientation notch/);
    });
  });

  describe('flange-down response format ([R269], [R290])', () => {
    // The same CAT40 ER16 body as bottom-up `heightMm` segments and as flange-down bottom distances
    const body = [
      {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
      {heightMm: 5, bottomDiameterMm: 24, topDiameterMm: 24, finish: 'dark'},
      {heightMm: 24, bottomDiameterMm: 32, topDiameterMm: 44.45, finish: 'steel'},
    ];
    const flangeDown = [
      {bottomFromFlangeMm: 24, topDiameterMm: 44.45, bottomDiameterMm: 32, finish: 'steel'},
      {bottomFromFlangeMm: 29, topDiameterMm: 24, bottomDiameterMm: 24, finish: 'dark'},
      {bottomFromFlangeMm: 47, topDiameterMm: 28, bottomDiameterMm: 28, finish: 'nut'},
    ];

    test('[E268] [R269] [R290] converts flange-down bottom distances to stored bottom-up segments; legacy heights still parse', () => {
      const current = parseHolderPhotoResponse(JSON.stringify({
        name: 'CAT40 ER16A', flange: 'CAT40', style: 'collet', segmentOrder: 'flange-down', segments: flangeDown,
      }));
      expect(current).toEqual({name: 'CAT40 ER16A', flange: 'CAT40', style: 'collet', segments: body});
      // Detected from the field name alone, too
      expect(parseHolderPhotoResponse(JSON.stringify({name: 'A', flange: 'CAT40', segments: flangeDown})).segments).toEqual(body);
      // Older bottom-up `heightMm` responses
      expect(parseHolderPhotoResponse(JSON.stringify({name: 'A', flange: 'CAT40', segments: body})).segments).toEqual(body);
      expect(HOLDER_PHOTO_PROMPT).toContain('"segmentOrder": "flange-down"');
      expect(HOLDER_PHOTO_PROMPT).toContain('"bottomFromFlangeMm"');
      expect(HOLDER_PHOTO_PROMPT).toMatch(/from the flange face downward/);
    });

    test('[R269] [R290] flange-down rows are sorted by distance; invalid and repeated distances are dropped', () => {
      const res = parseHolderPhotoResponse(JSON.stringify({name: 'A', segmentOrder: 'flange-down', segments: [
        flangeDown[2], flangeDown[0],
        {bottomFromFlangeMm: 29, topDiameterMm: 24, bottomDiameterMm: 24, finish: 'dark'},
        {...flangeDown[1], bottomDiameterMm: 99},  // repeated 29 mm: the first one wins
        {bottomFromFlangeMm: -3, topDiameterMm: 20, bottomDiameterMm: 20},
        {bottomFromFlangeMm: 'x', topDiameterMm: 20, bottomDiameterMm: 20},
        null,
      ]}));
      expect(res.segments).toEqual(body);
      expect(() => parseHolderPhotoResponse(JSON.stringify({name: 'A', segmentOrder: 'flange-down', segments: [
        {bottomFromFlangeMm: 0, topDiameterMm: 20, bottomDiameterMm: 20}]}))).toThrow(/valid holder body segments/i);
    });

    test('[E268] [E260] [R269] [R287] a BT40 flange returned flange-down from the gauge line is still stripped', () => {
      // The field BT40 reproduction, listed top-down: gauge neck, flange lands and groove, then the body
      const bt40TopDown = [
        {bottomFromFlangeMm: 2, topDiameterMm: 44.45, bottomDiameterMm: 44.45, finish: 'steel'},
        {bottomFromFlangeMm: 10, topDiameterMm: 63, bottomDiameterMm: 63, finish: 'steel'},
        {bottomFromFlangeMm: 13, topDiameterMm: 63, bottomDiameterMm: 56, finish: 'steel'},
        {bottomFromFlangeMm: 16, topDiameterMm: 56, bottomDiameterMm: 56, finish: 'steel'},
        {bottomFromFlangeMm: 19, topDiameterMm: 56, bottomDiameterMm: 63, finish: 'steel'},
        {bottomFromFlangeMm: 27, topDiameterMm: 63, bottomDiameterMm: 63, finish: 'steel'},
        ...flangeDown.map(r => ({...r, bottomFromFlangeMm: r.bottomFromFlangeMm + 27})),
      ];
      for (const extra of [{}, {flange: 'none'}, {cat40: false}]) {
        const res = parseHolderPhotoResponse(JSON.stringify({
          name: 'ER16 collet chuck', style: 'collet', segmentOrder: 'flange-down', ...extra, segments: bt40TopDown,
        }));
        expect(res.flange).toBe('BT40');
        expect(res.segments).toEqual(body);
      }
    });
  });

  describe('preparePhotoForGemini', () => {
    const origCreateImageBitmap = (globalThis as any).createImageBitmap;
    const origImage = (globalThis as any).Image;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    afterEach(() => {
      (globalThis as any).createImageBitmap = origCreateImageBitmap;
      (globalThis as any).Image = origImage;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    });

    test('[R269] encodes JPEG/PNG/WebP bytes with fallback when canvas is unavailable in jsdom', async () => {
      const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'holder.jpg', {type: 'image/jpeg'});
      const res = await preparePhotoForGemini(file);
      expect(res.mimeType).toBe('image/jpeg');
      expect(res.base64).toBe(Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'));

      // Normalizes non-standard image/jpg MIME and handles missing filename extension
      const jpgMime = new File([new Uint8Array([1, 2])], '', {type: 'image/jpg'});
      expect((await preparePhotoForGemini(jpgMime)).mimeType).toBe('image/jpeg');
      const pngNoExt = new File([new Uint8Array([1, 2])], '', {type: 'image/png'});
      expect((await preparePhotoForGemini(pngNoExt)).mimeType).toBe('image/png');
      const webpExt = new File([new Uint8Array([1, 2])], 'pic.WEBP', {type: ''});
      expect((await preparePhotoForGemini(webpExt)).mimeType).toBe('image/webp');
    });

    test('[R269] falls back to FileReader when file.arrayBuffer is absent and btoa when Buffer is unavailable', async () => {
      const bytes = new Uint8Array([65, 66, 67]);
      const fakeFile = new File([bytes], 'holder.png', {type: 'image/png'});
      Object.defineProperty(fakeFile, 'arrayBuffer', {value: undefined});

      const origBuffer = (globalThis as any).Buffer;
      try {
        (globalThis as any).Buffer = undefined;
        const res = await preparePhotoForGemini(fakeFile);
        expect(res).toEqual({base64: btoa('ABC'), mimeType: 'image/png'});
      } finally {
        (globalThis as any).Buffer = origBuffer;
      }

      // FileReader error rejects cleanly
      const badFile = new File([bytes], 'holder.png', {type: 'image/png'});
      Object.defineProperty(badFile, 'arrayBuffer', {value: undefined});
      jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (this: FileReader) {
        (this.onerror as any)?.(new Event('error'));
      });
      await expect(preparePhotoForGemini(badFile)).rejects.toThrow(/Could not read photo bytes/);

      // FileReader returning non-ArrayBuffer rejects cleanly
      jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (this: FileReader) {
        Object.defineProperty(this, 'result', {configurable: true, value: 'not-a-buffer'});
        (this.onload as any)?.(new Event('load'));
      });
      await expect(preparePhotoForGemini(badFile)).rejects.toThrow(/Could not read photo bytes/);
    });

    test('[R269] downscales oversized photos via createImageBitmap or Image+ObjectURL when canvas 2D is available', async () => {
      const drawImage = jest.fn();
      const mockCtx = {drawImage} as unknown as CanvasRenderingContext2D;
      const getCtxSpy = jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx as any);
      const toDataUrlSpy = jest.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,SCALEDJPEG');

      // 1) createImageBitmap path with > 1536 px image -> scales to 1536 max side
      const close = jest.fn();
      (globalThis as any).createImageBitmap = jest.fn(async () => ({width: 3072, height: 1536, close}));
      const file = new File([new Uint8Array([1, 2, 3, 4])], 'big.png', {type: 'image/png'});
      const scaled = await preparePhotoForGemini(file);
      expect(scaled).toEqual({base64: 'SCALEDJPEG', mimeType: 'image/jpeg'});
      expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1536, 768);
      expect(close).toHaveBeenCalledTimes(1);

      // 2) Small image <= 1536 px and <= 1.5 MB -> skips re-encoding and keeps original MIME
      (globalThis as any).createImageBitmap = jest.fn(async () => ({width: 800, height: 600, close}));
      const small = await preparePhotoForGemini(file);
      expect(small).toEqual({base64: Buffer.from([1, 2, 3, 4]).toString('base64'), mimeType: 'image/png'});

      // 3) Small dimensions but > 1.5 MB bytes -> re-encodes as JPEG at scale 1
      const bigBytes = new Uint8Array(1_500_001);
      bigBytes[0] = 7;
      const heavyFile = new File([bigBytes], 'heavy.png', {type: 'image/png'});
      const reencoded = await preparePhotoForGemini(heavyFile);
      expect(reencoded).toEqual({base64: 'SCALEDJPEG', mimeType: 'image/jpeg'});
      expect(drawImage).toHaveBeenLastCalledWith(expect.anything(), 0, 0, 800, 600);

      // 4) Invalid toDataURL prefix -> falls back to raw bytes
      toDataUrlSpy.mockReturnValue('data:image/png;base64,WRONG');
      (globalThis as any).createImageBitmap = jest.fn(async () => ({width: 2000, height: 1000, close}));
      const badDataUrl = await preparePhotoForGemini(file);
      expect(badDataUrl.mimeType).toBe('image/png');
      toDataUrlSpy.mockReturnValue('data:image/jpeg;base64,IMGSCALED');

      // 5) Image + URL.createObjectURL fallback when createImageBitmap is unavailable
      (globalThis as any).createImageBitmap = undefined;
      const revoke = jest.fn();
      URL.createObjectURL = jest.fn(() => 'blob:photo');
      URL.revokeObjectURL = revoke;
      class MockImg {
        naturalWidth = 2400;
        naturalHeight = 1200;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_v: string) { queueMicrotask(() => this.onload?.()); }
      }
      (globalThis as any).Image = MockImg;
      const imgRes = await preparePhotoForGemini(file);
      expect(imgRes).toEqual({base64: 'IMGSCALED', mimeType: 'image/jpeg'});
      expect(revoke).toHaveBeenCalledWith('blob:photo');

      // 6) Image decode error -> falls back cleanly and revokes object URL
      class BrokenImg {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_v: string) { queueMicrotask(() => this.onerror?.()); }
      }
      (globalThis as any).Image = BrokenImg;
      const brokenRes = await preparePhotoForGemini(file);
      expect(brokenRes.mimeType).toBe('image/png');
      expect(revoke).toHaveBeenCalledTimes(2);

      // 7) Zero-dimension image -> falls back cleanly
      class ZeroImg {
        naturalWidth = 0;
        naturalHeight = 0;
        width = 0;
        height = 0;
        onload: (() => void) | null = null;
        set src(_v: string) { queueMicrotask(() => this.onload?.()); }
      }
      (globalThis as any).Image = ZeroImg;
      expect((await preparePhotoForGemini(file)).mimeType).toBe('image/png');

      // 8) canvas.getContext throwing -> falls back cleanly
      getCtxSpy.mockImplementation(() => { throw new Error('canvas blocked'); });
      expect((await preparePhotoForGemini(file)).mimeType).toBe('image/png');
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

      // Defaults mimeType to image/jpeg if bridge omits it
      convertImageToJpeg.mockResolvedValueOnce({ok: true, base64: 'NO_MIME'} as any);
      expect(await preparePhotoForGemini(file)).toEqual({base64: 'NO_MIME', mimeType: 'image/jpeg'});
    });

    test('[R269] falls back to raw image/heic or image/heif when Electron converter is absent, returns ok=false, or throws', async () => {
      (window as any).touchncCam = {
        convertImageToJpeg: jest.fn(async () => ({ok: false})),
      };
      const file = new File([new Uint8Array([9, 8, 7])], 'holder.HEIC', {type: ''});
      const res = await preparePhotoForGemini(file);
      expect(res.mimeType).toBe('image/heic');
      expect(res.base64).toBe(Buffer.from([9, 8, 7]).toString('base64'));

      (window as any).touchncCam = {
        convertImageToJpeg: jest.fn(async () => { throw new Error('sips failed'); }),
      };
      const heif = new File([new Uint8Array([5, 6])], 'holder.heif', {type: 'image/heif'});
      expect(await preparePhotoForGemini(heif)).toEqual({
        base64: Buffer.from([5, 6]).toString('base64'),
        mimeType: 'image/heif',
      });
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
              {type: 'thinking', content: [{type: 'text', text: 'ignored'}]},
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
        flange: 'CAT40',
        style: 'collet',
        segments: [
          {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'},
          {heightMm: 30, bottomDiameterMm: 30, topDiameterMm: 44.45, finish: 'steel'},
        ],
      });
    });

    test('[R269] parses outputs[] fallback and handles empty/malformed/aborted/HTTP error responses', async () => {
      // outputs[] fallback when steps[] is absent
      const fetchOutputs = jest.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          outputs: [{
            type: 'text',
            text: JSON.stringify({
              name: 'ER20',
              cat40: false,
              segments: [{heightMm: 19, bottomDiameterMm: 34, topDiameterMm: 34, finish: 'nut'}],
            }),
          }],
        }),
      })) as any;
      const fromOutputs = await extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: 'k1',
        model: 'm1',
        fetchImpl: fetchOutputs,
      });
      expect(fromOutputs.name).toBe('ER20');

      // Empty base64 rejected before fetch
      const unusedFetch = jest.fn() as any;
      await expect(extractHolderFromPhoto({
        base64: '',
        mimeType: 'image/jpeg',
        apiKey: 'k1',
        model: 'm1',
        fetchImpl: unusedFetch,
      })).rejects.toThrow(/empty/i);
      expect(unusedFetch).not.toHaveBeenCalled();

      // Pre-aborted signal rejected before fetch
      const preAbort = new AbortController();
      preAbort.abort();
      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: 'k1',
        model: 'm1',
        signal: preAbort.signal,
        fetchImpl: unusedFetch,
      })).rejects.toMatchObject({name: 'AbortError'});

      // AbortError thrown during fetch is rethrown unmodified
      const abortErr = Object.assign(new Error('Aborted'), {name: 'AbortError'});
      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: 'k1',
        model: 'm1',
        fetchImpl: jest.fn(async () => { throw abortErr; }) as any,
      })).rejects.toBe(abortErr);

      // Non-Error rejection redacts API key
      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: 'SECRET_XYZ',
        model: 'm1',
        fetchImpl: jest.fn(async () => { throw 'raw boom SECRET_XYZ'; }) as any,
      })).rejects.toThrow('raw boom [REDACTED]');

      // Non-JSON response on error status vs OK status
      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: 'k1',
        model: 'm1',
        fetchImpl: jest.fn(async () => ({ok: false, status: 502, json: async () => { throw new Error('html'); }})) as any,
      })).rejects.toThrow('Gemini request failed (HTTP 502).');

      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: 'k1',
        model: 'm1',
        fetchImpl: jest.fn(async () => ({ok: true, status: 200, json: async () => { throw new Error('bad'); }})) as any,
      })).rejects.toThrow('Invalid JSON response from Gemini.');

      // HTTP error without error.message
      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: 'k1',
        model: 'm1',
        fetchImpl: jest.fn(async () => ({ok: false, status: 500, json: async () => ({})})) as any,
      })).rejects.toThrow('Gemini request failed (HTTP 500).');

      // OK response with no model text
      await expect(extractHolderFromPhoto({
        base64: 'AAA',
        mimeType: 'image/jpeg',
        apiKey: 'k1',
        model: 'm1',
        fetchImpl: jest.fn(async () => ({ok: true, status: 200, json: async () => ({steps: [], outputs: []})})) as any,
      })).rejects.toThrow('Gemini returned no holder profile.');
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
