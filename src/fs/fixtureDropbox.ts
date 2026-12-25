import {Fixture, sanitizeFixture} from '../cam/fixtures';
import {DropboxClient, DropboxError} from './dropbox';

/** Fixed Dropbox file of the fixture library export, from the API root ([R310], [C8]). */
export const FIXTURES_DROPBOX_PATH = '/TouchNC/fixtures.json';
/** `version` of the fixture library export format ([R310]). */
export const FIXTURES_EXPORT_VERSION = 1;

/** [M80] when `fixtures.json` does not exist in Dropbox ([R311]). */
export const FIXTURES_EXPORT_MISSING = 'No fixtures.json in Dropbox \u2014 export first';

/** The export file text: `{version: 1, exportedAt, fixtures}` with stored fields ([R310]). */
export function fixtureExportJson(fixtures: readonly Fixture[], now: Date = new Date()): string {
  return JSON.stringify({version: FIXTURES_EXPORT_VERSION, exportedAt: now.toISOString(), fixtures}, null, 2);
}

/**
 * Parses and sanitizes an export file ([R311]). Throws [M80] `Invalid fixtures.json: …` when the
 * JSON, version or any fixture is invalid, an ID repeats, or there are no fixtures.
 */
export function parseFixtureExport(text: string): Fixture[] {
  let js: any;
  try {
    js = JSON.parse(text);
  } catch {
    throw new Error('Invalid fixtures.json: not JSON');
  }
  if (!js || typeof js != 'object' || js.version !== FIXTURES_EXPORT_VERSION || !Array.isArray(js.fixtures)) {
    throw new Error('Invalid fixtures.json: expected {version: 1, fixtures: [...]}');
  }
  const out: Fixture[] = [];
  const ids = new Set<string>();
  js.fixtures.forEach((raw: unknown, i: number) => {
    const f = sanitizeFixture(raw);
    if (!f) throw new Error(`Invalid fixtures.json: fixture ${i + 1} is invalid`);
    if (ids.has(f.id)) throw new Error(`Invalid fixtures.json: duplicate fixture ID ${f.id}`);
    ids.add(f.id);
    out.push(f);
  });
  if (out.length == 0) throw new Error('Invalid fixtures.json: no fixtures');
  return out;
}

/** Writes the library to {@link FIXTURES_DROPBOX_PATH}, replacing any earlier export ([R310]). */
export async function exportFixturesToDropbox(client: DropboxClient, fixtures: readonly Fixture[]): Promise<void> {
  await client.overwriteFile(FIXTURES_DROPBOX_PATH, new TextEncoder().encode(fixtureExportJson(fixtures)));
}

/** Downloads and parses {@link FIXTURES_DROPBOX_PATH} ([R311]); a missing file throws [M80]. */
export async function fetchFixturesFromDropbox(client: DropboxClient): Promise<Fixture[]> {
  let bytes: Uint8Array;
  try {
    bytes = (await client.download(FIXTURES_DROPBOX_PATH)).bytes;
  } catch (e) {
    if (e instanceof DropboxError && e.status == 409 && /not_found/.test(e.message)) {
      throw new Error(FIXTURES_EXPORT_MISSING);
    }
    throw e;
  }
  return parseFixtureExport(new TextDecoder().decode(bytes));
}
