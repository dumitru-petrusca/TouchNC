import {
  CAT40_FLANGE_SEGMENTS, cloneHolder, formatHolderComment, getDefaultHolder, hasCat40Flange,
  holderMaxDiameter, holderRadiusAt, holderTotalHeight, parseHolderComment,
  DEFAULT_HOLDERS, sanitizeHolder, sanitizeHolderSegment, sanitizeHolderSegments, seedHolderLibrary, slugifyHolderId,
  detectFlange, FLANGE_SPECS, HOLDER_FLANGES, parseFlange, splitFlange, withFlange,
} from './toolHolders';

describe('tool holder library ([R258])', () => {
  test('[E210] [R258] ships all 13 default holders with realistic bottom-up segments and ER32 Ø50×22.5 nut nose', () => {
    const ids = DEFAULT_HOLDERS.map(h => h.id);
    expect(ids).toEqual([
      'er11', 'er16', 'er16-mini', 'er20', 'er25', 'er32', 'tg100',
      'weldon-1-4', 'weldon-3-8', 'weldon-1-2', 'weldon-3-4',
      'chuck-10', 'chuck-13',
    ]);
    for (const h of DEFAULT_HOLDERS) {
      expect(h.segments.length).toBeGreaterThanOrEqual(3 + CAT40_FLANGE_SEGMENTS.length);
      expect(holderTotalHeight(h.segments)).toBeGreaterThan(60);
      expect(holderMaxDiameter(h.segments)).toBe(63.5);
      // Every default holder ends with the ASME B5.50 CAT40 V-flange + Ø44.45 mm gauge neck
      expect(h.segments.slice(-CAT40_FLANGE_SEGMENTS.length)).toEqual(CAT40_FLANGE_SEGMENTS);
    }

    const er32 = getDefaultHolder('er32')!;
    expect(er32.name).toBe('ER32');
    expect(er32.segments[0]).toEqual({heightMm: 22.5, bottomDiameterMm: 50, topDiameterMm: 50, finish: 'nut'});

    const er16 = getDefaultHolder('er16')!;
    expect(er16.segments[0]).toEqual({heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut'});

    const chuck13 = getDefaultHolder('chuck-13')!;
    expect(chuck13.segments[0]).toEqual({heightMm: 12, bottomDiameterMm: 22, topDiameterMm: 34, finish: 'steel'});
    expect(chuck13.segments[1]).toEqual({heightMm: 45, bottomDiameterMm: 43, topDiameterMm: 43, finish: 'knurled'});

    // Default seed holders are frozen and getters return independent clones
    expect(Object.isFrozen(DEFAULT_HOLDERS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_HOLDERS[0].segments)).toBe(true);
    er32.segments[0].heightMm = 999;
    expect(getDefaultHolder('er32')!.segments[0].heightMm).toBe(22.5);
  });

  test('[E255] [R286] seedHolderLibrary puts the defaults first, then saved holders; saved wins on ID clash', () => {
    const tts = {id: 'tts', name: 'TTS', segments: [{heightMm: 25, bottomDiameterMm: 25, topDiameterMm: 25}]};
    const myEr16 = {id: 'er16', name: 'My ER16', segments: [{heightMm: 30, bottomDiameterMm: 30, topDiameterMm: 30}]};
    const seeded = seedHolderLibrary([tts, myEr16, {...tts, name: 'dup'}]);
    expect(seeded.map(h => h.id)).toEqual([...DEFAULT_HOLDERS.map(h => h.id).filter(id => id != 'er16'), 'tts', 'er16']);
    expect(seeded.find(h => h.id == 'er16')!.name).toBe('My ER16');
    expect(seeded.find(h => h.id == 'tts')!.name).toBe('TTS');
    expect(seedHolderLibrary([]).map(h => h.id)).toEqual(DEFAULT_HOLDERS.map(h => h.id));
    seeded[0].segments[0].heightMm = 999;
    expect(DEFAULT_HOLDERS[0].segments[0].heightMm).not.toBe(999);
  });

  test('[R258] sanitizeHolder / sanitizeHolderSegments validate dimensions and finishes', () => {
    expect(sanitizeHolderSegment({heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'NUT'})).toEqual({
      heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut',
    });
    expect(sanitizeHolderSegment({heightMm: 0, bottomDiameterMm: 20, topDiameterMm: 20})).toBeUndefined();
    expect(sanitizeHolderSegment({heightMm: 10, bottomDiameterMm: -5, topDiameterMm: 20})).toBeUndefined();
    expect(sanitizeHolderSegment({heightMm: NaN, bottomDiameterMm: 20, topDiameterMm: 20})).toBeUndefined();
    expect(sanitizeHolderSegment({heightMm: 10, bottomDiameterMm: 20, topDiameterMm: 20, finish: 'gold'})).toEqual({
      heightMm: 10, bottomDiameterMm: 20, topDiameterMm: 20,
    });

    expect(sanitizeHolderSegments([
      {heightMm: 10, bottomDiameterMm: 20, topDiameterMm: 24, finish: 'steel'},
      {heightMm: -1, bottomDiameterMm: 20, topDiameterMm: 20},
    ])).toHaveLength(1);

    expect(sanitizeHolder({id: 'custom-1', name: 'TTS 3/8" Weldon', style: 'weldon', segments: [{heightMm: 25, bottomDiameterMm: 25, topDiameterMm: 25}]})).toEqual({
      id: 'custom-1',
      name: 'TTS 3/8" Weldon',
      style: 'weldon',
      segments: [{heightMm: 25, bottomDiameterMm: 25, topDiameterMm: 25}],
    });
    expect(sanitizeHolder({id: '', name: 'x', segments: [{heightMm: 10, bottomDiameterMm: 10, topDiameterMm: 10}]})).toBeUndefined();
    expect(sanitizeHolder({id: 'a', name: 'x', segments: []})).toBeUndefined();
  });

  test('[R258] holderTotalHeight, holderMaxDiameter, and holderRadiusAt interpolate tapered segments and boundaries', () => {
    const segs = [
      {heightMm: 10, bottomDiameterMm: 20, topDiameterMm: 30, finish: 'steel' as const},
      {heightMm: 20, bottomDiameterMm: 40, topDiameterMm: 40, finish: 'dark' as const},
    ];
    expect(holderTotalHeight(segs)).toBe(30);
    expect(holderMaxDiameter(segs)).toBe(40);

    expect(holderRadiusAt(segs, -0.01)).toBeUndefined();
    expect(holderRadiusAt(segs, 0)).toBeCloseTo(10, 5);
    expect(holderRadiusAt(segs, 5)).toBeCloseTo(12.5, 5);
    // Exact step boundary uses the larger radius conservatively
    expect(holderRadiusAt(segs, 10)).toBeCloseTo(20, 5);
    expect(holderRadiusAt(segs, 20)).toBeCloseTo(20, 5);
    expect(holderRadiusAt(segs, 30)).toBeCloseTo(20, 5);
    expect(holderRadiusAt(segs, 30.01)).toBeUndefined();
    expect(holderRadiusAt([], 5)).toBeUndefined();
  });

  test('[R260] formatHolderComment and parseHolderComment round-trip mm and inch profiles', () => {
    const segs = [
      {heightMm: 18, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut' as const},
      {heightMm: 25, bottomDiameterMm: 32, topDiameterMm: 32, finish: 'steel' as const},
      {heightMm: 12.5, bottomDiameterMm: 20, topDiameterMm: 36},
    ];
    const encoded = formatHolderComment(segs);
    expect(encoded).toBe('28-28x18:nut,32-32x25:steel,20-36x12.5');
    expect(parseHolderComment(encoded)).toEqual(segs);

    // Inch scale (G20)
    const inchSegs = parseHolderComment('1-1x0.5:nut', 25.4);
    expect(inchSegs).toEqual([{heightMm: 12.7, bottomDiameterMm: 25.4, topDiameterMm: 25.4, finish: 'nut'}]);

    // Garbage ignored
    expect(parseHolderComment('not-a-holder')).toEqual([]);
    expect(parseHolderComment('')).toEqual([]);
  });

  test('[R286] slugifyHolderId avoids existing library IDs only', () => {
    expect(slugifyHolderId('TTS 3/8" Weldon')).toBe('tts-3-8-weldon');
    expect(slugifyHolderId('ER16')).toBe('er16');
    expect(slugifyHolderId('ER16', DEFAULT_HOLDERS.map(h => h.id))).toBe('er16-2');
    expect(slugifyHolderId('My Holder', ['my-holder', 'my-holder-2'])).toBe('my-holder-3');
    const c = cloneHolder(DEFAULT_HOLDERS[0]);
    expect(c).toEqual(DEFAULT_HOLDERS[0]);
    expect(c).not.toBe(DEFAULT_HOLDERS[0]);
  });

  test('[R258] [R287] hasCat40Flange, splitFlange, and withFlange detect, split, and recombine the CAT40 mount cleanly', () => {
    // Every default holder ends with the CAT40 V-flange after >= 3 body segments
    for (const h of DEFAULT_HOLDERS) {
      expect(hasCat40Flange(h.segments)).toBe(true);
      const split = splitFlange(h.segments);
      expect(split.flange).toBe('CAT40');
      expect(split.body.length).toBe(h.segments.length - CAT40_FLANGE_SEGMENTS.length);
      expect(withFlange(split.body, 'CAT40')).toEqual(h.segments);
      expect(withFlange(split.body)).toEqual(split.body);
    }

    // Bare flange with no body segment is not treated as a mounted CAT40 holder
    expect(hasCat40Flange(CAT40_FLANGE_SEGMENTS)).toBe(false);
    expect(splitFlange(CAT40_FLANGE_SEGMENTS)).toEqual({body: [...CAT40_FLANGE_SEGMENTS]});

    // Dimensions within 1e-3 mm tolerance still match; > 1e-3 mm or different finish do not
    const body = [{heightMm: 20, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut' as const}];
    const withinTol = [
      ...body,
      ...CAT40_FLANGE_SEGMENTS.map((s, i) => i == 0 ? {...s, heightMm: s.heightMm + 0.0005} : {...s}),
    ];
    expect(hasCat40Flange(withinTol)).toBe(true);

    const outOfTol = [
      ...body,
      ...CAT40_FLANGE_SEGMENTS.map((s, i) => i == 0 ? {...s, bottomDiameterMm: s.bottomDiameterMm + 0.01} : {...s}),
    ];
    expect(hasCat40Flange(outOfTol)).toBe(false);

    const wrongFinish = [
      ...body,
      ...CAT40_FLANGE_SEGMENTS.map((s, i) => i == 1 ? {...s, finish: 'nut' as const} : {...s}),
    ];
    expect(hasCat40Flange(wrongFinish)).toBe(false);

    // Split & recombine return fresh copies (no shared mutation)
    const plain = splitFlange(body);
    expect(plain).toEqual({body});
    plain.body[0].heightMm = 99;
    expect(body[0].heightMm).toBe(20);
  });

  test('[E259] [R287] CAT40, BT40, CAT30 and BT30 flanges have standard dimensions and split/recombine exactly', () => {
    const body = [{heightMm: 20, bottomDiameterMm: 28, topDiameterMm: 28, finish: 'nut' as const}];
    const expected = {
      CAT40: {od: 63.5, gauge: 44.45, thick: 15.9, gaugeLen: 19.1, notch: true},
      BT40: {od: 63, gauge: 44.45, thick: 25, gaugeLen: 27, notch: false},
      CAT30: {od: 46.02, gauge: 31.75, thick: 15.9, gaugeLen: 19.1, notch: true},
      BT30: {od: 46, gauge: 31.75, thick: 20, gaugeLen: 22, notch: false},
    };
    expect(HOLDER_FLANGES).toEqual(['CAT40', 'BT40', 'CAT30', 'BT30']);
    for (const f of HOLDER_FLANGES) {
      const spec = FLANGE_SPECS[f], e = expected[f];
      expect(spec).toMatchObject({flangeDiameterMm: e.od, gaugeDiameterMm: e.gauge, flangeThicknessMm: e.thick,
        gaugeLengthMm: e.gaugeLen, driveSlotWidthMm: 16.1, orientationNotch: e.notch});
      const flangeSegs = spec.segments.slice(0, -1), neck = spec.segments.at(-1)!;
      expect(holderTotalHeight(flangeSegs)).toBeCloseTo(e.thick, 6);
      expect(holderTotalHeight(spec.segments)).toBeCloseTo(e.gaugeLen, 6);
      expect(holderMaxDiameter(spec.segments)).toBe(e.od);
      expect(neck).toMatchObject({bottomDiameterMm: e.gauge, topDiameterMm: e.gauge});
      const full = withFlange(body, f);
      expect(detectFlange(full)).toBe(f);
      expect(splitFlange(full)).toEqual({body, flange: f});
      expect(holderTotalHeight(full)).toBeCloseTo(20 + e.gaugeLen, 6);
      expect(holderMaxDiameter(full)).toBe(e.od);
    }
    expect(hasCat40Flange(withFlange(body, 'BT40'))).toBe(false);
    expect(parseFlange(' bt-40 ')).toBe('BT40');
    expect(parseFlange('CAT 30')).toBe('CAT30');
    expect(parseFlange('none')).toBeUndefined();
    expect(parseFlange('SK40')).toBeUndefined();
  });
});
