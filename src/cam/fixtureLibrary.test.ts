jest.mock('../http/http', () => ({
  sendHttpRequest: jest.fn(),
  writeFile: jest.fn(() => Promise.resolve({ok: true})),
}));
jest.mock('../http/connection', () => ({
  isOffline: jest.fn(() => false),
}));
jest.mock('../messages/messages', () => ({
  messages: {info: jest.fn(), warning: jest.fn(), error: jest.fn()},
}));

import {sendHttpRequest, writeFile} from '../http/http';
import {isOffline} from '../http/connection';
import {messages} from '../messages/messages';
import {
  deleteFixture, FIXTURES_FILE_NAME, fixturesPending, getFixture, getFixtures, importFixtures, loadFixtureLibrary,
  reloadFixturesFromCacheForTests, saveFixture, setFixturesForTests,
} from './fixtureLibrary';
import {
  chuckSizeError, DEFAULT_FIXTURES, kurtVise, sanitizeFixture, sanitizeFixtureList, slugifyFixtureId, viseBody,
  viseSizeError, ViseFixtureParams,
} from './fixtures';

const written = () => JSON.parse((writeFile as jest.Mock).mock.calls.at(-1)![1]);

describe('[R308] fixture library', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    (isOffline as jest.Mock).mockReturnValue(false);
    reloadFixturesFromCacheForTests();
  });

  test('[E297] [R308] seeded with the former presets, sorted by name; deleting writes fixtures.json and stays deleted', async () => {
    expect(getFixtures().map(f => f.name)).toEqual(['3-jaw 100mm', '4-jaw 100mm', 'Kurt 4"', 'Kurt 6"']);
    expect(getFixture('kurt-4')).toEqual({
      id: 'kurt-4', kind: 'vise', name: 'Kurt 4"', style: 'kurt', jawWidthMm: 101.6, jawHeightMm: 31.75, jawThicknessMm: 15.88,
      maxOpeningMm: 115, bodyLengthMm: 252.76, bodyWidthMm: 109.6, bodyHeightMm: 73, baseWidthMm: 135.904, baseHeightMm: 8.25,
    });
    expect(getFixture('kurt-6')).toMatchObject({jawWidthMm: 152.4, jawHeightMm: 44.45, jawThicknessMm: 18.4, maxOpeningMm: 228,
      bodyLengthMm: 394.8, bodyWidthMm: 160.4, bodyHeightMm: 88, baseWidthMm: 198.896, baseHeightMm: 8.71});
    expect(getFixture('3-jaw-100mm')).toEqual({id: '3-jaw-100mm', kind: 'chuck', name: '3-jaw 100mm', jawCount: 3,
      bodyDiameterMm: 100, bodyHeightMm: 45, jawWidthMm: 16, jawSteps: 2});
    // the former presets' jaw body depths
    expect(viseBody(kurtVise('kurt-4')).housingDepthMm).toBe(38);
    expect(viseBody(kurtVise('kurt-6')).housingDepthMm).toBe(50);

    await deleteFixture('kurt-4');
    expect(writeFile).toHaveBeenCalledWith(FIXTURES_FILE_NAME, expect.any(String));
    expect(written()).toMatchObject({version: 1});
    expect(written().fixtures.map((f: any) => f.id)).toEqual(['kurt-6', '3-jaw-100mm', '4-jaw-100mm']);
    // reload from the controller file and from the cache: still gone
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify(written()));
    await loadFixtureLibrary();
    expect(getFixture('kurt-4')).toBeUndefined();
    reloadFixturesFromCacheForTests();
    expect(getFixtures()).toHaveLength(3);
    // an empty library stays empty
    for (const f of getFixtures()) await deleteFixture(f.id);
    expect(written().fixtures).toEqual([]);
    reloadFixturesFromCacheForTests();
    expect(getFixtures()).toEqual([]);
  });

  test('[E297] [R308] [M78] invalid entries and repeated IDs are dropped with a warning, the rest load', async () => {
    const good = DEFAULT_FIXTURES.map(f => ({...f}));
    (sendHttpRequest as jest.Mock).mockResolvedValueOnce(JSON.stringify({version: 1, fixtures: [
      good[0], {...good[1], jawWidthMm: -1}, good[2], {...good[2]}, {id: 'x', kind: 'chuck', name: 'X'},
    ]}));
    await loadFixtureLibrary();
    expect(getFixtures().map(f => f.id).sort()).toEqual(['3-jaw-100mm', 'kurt-4']);
    expect(messages.warning).toHaveBeenCalledWith('Ignored invalid fixture 2 in fixtures.json');
    expect(messages.warning).toHaveBeenCalledWith('Ignored invalid fixture 4 in fixtures.json');
    expect(messages.warning).toHaveBeenCalledWith('Ignored invalid fixture 5 in fixtures.json');
    // a missing file (404) keeps the library
    (sendHttpRequest as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('404'), {status: 404}));
    await loadFixtureLibrary();
    expect(getFixtures()).toHaveLength(2);
    // a corrupt cache entry is dropped the same way
    localStorage.setItem('touchnc.fixtures', JSON.stringify({version: 1, fixtures: [good[0], {id: 'bad'}]}));
    reloadFixturesFromCacheForTests();
    expect(getFixtures().map(f => f.id)).toEqual(['kurt-4']);
    expect(messages.warning).toHaveBeenCalledWith('Ignored invalid fixture 2 in the fixture cache');
  });

  test('[E298] [R308] [D20] offline edits save to the cache, stay pending and are written (not read) on the next connect', async () => {
    (isOffline as jest.Mock).mockReturnValue(true);
    expect(await saveFixture({...getFixture('kurt-6')!, name: 'Shop vise'})).toBe(true);
    expect(writeFile).not.toHaveBeenCalled();
    expect(fixturesPending()).toBe(true);
    reloadFixturesFromCacheForTests();  // survives a page reload
    expect(getFixture('kurt-6')!.name).toBe('Shop vise');
    expect(fixturesPending()).toBe(true);
    // connect: the cached library is written to fixtures.json instead of reading it
    (isOffline as jest.Mock).mockReturnValue(false);
    await loadFixtureLibrary();
    expect(sendHttpRequest).not.toHaveBeenCalled();
    expect(written().fixtures.find((f: any) => f.id == 'kurt-6').name).toBe('Shop vise');
    expect(fixturesPending()).toBe(false);
    // a failed write warns and stays pending
    (writeFile as jest.Mock).mockRejectedValueOnce(new Error('timeout'));
    await saveFixture({...getFixture('kurt-6')!, name: 'Vise B'});
    expect(messages.warning).toHaveBeenCalledWith('Cannot save fixtures.json: timeout');
    expect(fixturesPending()).toBe(true);
  });

  test('[R311] import merges by ID in one save: same ID replaces, others are added, none deleted', async () => {
    const res = await importFixtures([{...getFixture('kurt-6')!, jawWidthMm: 150}, {...getFixture('kurt-4')!, id: 'soft-jaws', name: 'Soft jaws'}]);
    expect(res).toEqual({ok: true, added: 1, replaced: 1});
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(getFixtures()).toHaveLength(5);
    expect(getFixture('kurt-6')!.jawWidthMm).toBe(150);
    expect(await importFixtures([{...getFixture('kurt-4')!, jawWidthMm: 0}])).toMatchObject({ok: false});
    expect(getFixtures()).toHaveLength(5);
    setFixturesForTests();
  });
});

describe('[R308] [M79] fixture sanitizing and size checks', () => {
  test('[R308] sanitize drops unknown fields and rejects missing, out-of-range or inconsistent sizes', () => {
    const k4 = {...DEFAULT_FIXTURES[0], extra: 1} as any;
    expect(sanitizeFixture(k4)).toEqual(DEFAULT_FIXTURES[0]);
    expect(sanitizeFixture({...k4, id: 'Bad ID'})).toBeUndefined();
    expect(sanitizeFixture({...k4, style: 'fancy'})).toBeUndefined();
    expect(sanitizeFixture({...k4, name: '  '})).toBeUndefined();
    expect(sanitizeFixture({...k4, bodyHeightMm: 20})).toBeUndefined();  // below the jaw plates
    const chuck = DEFAULT_FIXTURES.find(f => f.id == '3-jaw-100mm')!;
    expect(sanitizeFixture({...chuck, jawHeightMm: 12, jawDepthMm: 30})).toMatchObject({jawHeightMm: 12, jawDepthMm: 30});
    expect(sanitizeFixture({...chuck, jawSteps: 4})).toBeUndefined();
    expect(sanitizeFixture({...chuck, jawCount: 5})).toBeUndefined();
    expect(sanitizeFixture({...chuck, jawDepthMm: 60})).toBeUndefined();
    const dropped: number[] = [];
    expect(sanitizeFixtureList([k4, {}, k4], i => dropped.push(i))).toHaveLength(1);
    expect(dropped).toEqual([2, 3]);
    expect(slugifyFixtureId('Kurt 4" copy', ['kurt-4in-copy'])).toBe('kurt-4in-copy-2');
  });

  test('[M79] size checks name the field and its limit', () => {
    const k6 = kurtVise('kurt-6');
    const v = (over: Partial<ViseFixtureParams>) => viseSizeError({...k6, ...over});
    expect(v({})).toBeUndefined();
    expect(v({jawHeightMm: 0})).toEqual({field: 'jawHeightMm', rel: 'more', limitMm: 0});
    expect(v({bodyHeightMm: 40})).toEqual({field: 'bodyHeightMm', rel: 'more', limitMm: 44.45});
    expect(v({bodyLengthMm: 250})).toMatchObject({field: 'bodyLengthMm', rel: 'more'});
    expect(v({baseWidthMm: 160})).toEqual({field: 'baseWidthMm', rel: 'more', limitMm: 160.4});
    expect(v({baseHeightMm: 50})).toMatchObject({field: 'baseHeightMm', rel: 'less'});
    const c = {...DEFAULT_FIXTURES.find(f => f.id == '3-jaw-100mm')!} as any;
    expect(chuckSizeError({...c, jawWidthMm: 100})).toEqual({field: 'jawWidthMm', rel: 'less', limitMm: 100});
    expect(chuckSizeError({...c, jawDepthMm: 50})).toEqual({field: 'jawDepthMm', rel: 'less', limitMm: 50});
  });
});
