import {fixtureLibraryChannel} from '../events/eventbus';
import {isOffline} from '../http/connection';
import {sendHttpRequest, writeFile} from '../http/http';
import {messages} from '../messages/messages';
import {cloneFixture, compareFixtureNames, DEFAULT_FIXTURES, Fixture, sanitizeFixture, sanitizeFixtureList} from './fixtures';

/**
 * The workholding fixture library store ([R308], [D20]): LocalFS `fixtures.json`
 * (`{version: 1, fixtures}`) with a `localStorage` copy for offline CAM. Like `machine.json`
 * ([R270]) every edit writes the cache first, then the file; an edit that could not reach the
 * controller marks the cache pending and the next connect uploads it instead of reading the file.
 */

export const FIXTURES_FILE_NAME = 'fixtures.json';
export const FIXTURES_VERSION = 1;
const CACHE_KEY = 'touchnc.fixtures';

interface CachedLibrary {
  fixtures: Fixture[]
  pending: boolean
}

let library = new Map<string, Fixture>();
let pending = false;
let generation = 0;

function setLibrary(list: readonly Fixture[]) {
  library = new Map(list.map(f => [f.id, cloneFixture(f)]));
}

/** Reads the cache, dropping invalid entries with [M78]; undefined without a usable cache. */
function readCache(): CachedLibrary | undefined {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return undefined;
    const js = JSON.parse(raw);
    if (!js || typeof js != 'object' || !Array.isArray(js.fixtures)) return undefined;
    const fixtures = sanitizeFixtureList(js.fixtures, i => messages.warning(`Ignored invalid fixture ${i} in the fixture cache`));
    return {fixtures, pending: js.pending === true};
  } catch {
    return undefined;
  }
}

function writeCache() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({version: FIXTURES_VERSION, fixtures: [...library.values()], pending}));
  } catch {
    // ignore storage quota / unavailable errors
  }
}

function initFromCache() {
  const cached = readCache();
  setLibrary(cached ? cached.fixtures : DEFAULT_FIXTURES);
  pending = cached?.pending ?? false;
}

initFromCache();

/** The `fixtures.json` text: the whole library ([R308]). */
export function fixturesFileJson(fixtures: readonly Fixture[] = [...library.values()]): string {
  return JSON.stringify({version: FIXTURES_VERSION, fixtures}, null, 2);
}

/** Every library fixture sorted by name (natural, case-insensitive), as clones ([R308]). */
export function getFixtures(): Fixture[] {
  return [...library.values()].sort(compareFixtureNames).map(cloneFixture);
}

/** A clone of the library fixture with this ID, or undefined. */
export function getFixture(id: string | undefined): Fixture | undefined {
  const f = id ? library.get(id) : undefined;
  return f ? cloneFixture(f) : undefined;
}

/** True while an offline edit (or failed write) waits to be written to `fixtures.json`. */
export function fixturesPending(): boolean {
  return pending;
}

/** Writes the library to `fixtures.json` when online; keeps it pending otherwise or on failure ([R308]). */
async function persist(): Promise<void> {
  generation++;
  pending = true;
  writeCache();
  fixtureLibraryChannel.sendEvent();
  if (isOffline()) return;
  const gen = generation;
  try {
    await writeFile(FIXTURES_FILE_NAME, fixturesFileJson());
    if (gen == generation) {
      pending = false;
      writeCache();
    }
  } catch (e) {
    messages.warning(`Cannot save ${FIXTURES_FILE_NAME}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Adds or replaces a library fixture and saves the library ([R308], [R309]); false when invalid. */
export async function saveFixture(fixture: Fixture): Promise<boolean> {
  const clean = sanitizeFixture(fixture);
  if (!clean) return false;
  library.set(clean.id, clean);
  await persist();
  return true;
}

/** Deletes a library fixture ([R309]); setups keep their snapshot ([R313]). False for unknown IDs. */
export async function deleteFixture(id: string): Promise<boolean> {
  if (!library.delete(id)) return false;
  await persist();
  return true;
}

/**
 * Merges fixtures in one save ([R311]): same ID replaces, others are added, none is deleted. Any
 * invalid fixture rejects the whole batch with the library unchanged.
 */
export async function importFixtures(fixtures: readonly Fixture[]): Promise<{ ok: true, added: number, replaced: number } | { ok: false, error: string }> {
  const clean: Fixture[] = [];
  for (const f of fixtures) {
    const c = sanitizeFixture(f);
    if (!c) return {ok: false, error: `fixture ${f && (f as Fixture).id || '?'} is invalid`};
    clean.push(c);
  }
  let replaced = 0;
  for (const f of clean) {
    if (library.has(f.id)) replaced++;
    library.set(f.id, f);
  }
  await persist();
  return {ok: true, added: clean.length - replaced, replaced};
}

/**
 * Loads the library on connect ([R308]): offline (or without a controller) the cache; with pending
 * offline edits uploads the cache instead of reading; else reads `fixtures.json`, dropping invalid
 * entries with [M78] (a missing or unreadable file keeps the cache or defaults).
 */
export async function loadFixtureLibrary(): Promise<Fixture[]> {
  if (isOffline()) return getFixtures();
  if (pending) {
    await persist();
    return getFixtures();
  }
  const gen = generation;
  let text: string;
  try {
    text = await sendHttpRequest(`/${FIXTURES_FILE_NAME}`);
  } catch {
    return getFixtures();  // no file yet (404) or unreachable: keep the cache / defaults
  }
  if (gen != generation) return getFixtures();
  try {
    const js = JSON.parse(text);
    if (!js || typeof js != 'object' || !Array.isArray(js.fixtures)) throw new Error('expected {version: 1, fixtures: [...]}');
    const list = sanitizeFixtureList(js.fixtures, i => messages.warning(`Ignored invalid fixture ${i} in ${FIXTURES_FILE_NAME}`));
    setLibrary(list);
    pending = false;
    writeCache();
    fixtureLibraryChannel.sendEvent();
  } catch (e) {
    messages.warning(`Cannot read ${FIXTURES_FILE_NAME}: ${e instanceof Error ? e.message : e}`);
  }
  return getFixtures();
}

/** Resets the store for unit tests: the given library (default: the seeded defaults), nothing pending. */
export function setFixturesForTests(list?: readonly Fixture[], opts: { pending?: boolean } = {}): void {
  setLibrary(list ?? DEFAULT_FIXTURES);
  pending = opts.pending ?? false;
  generation++;
  writeCache();
}

/** Re-reads the cache as at startup (unit tests). */
export function reloadFixturesFromCacheForTests(): void {
  initFromCache();
}
