import {
  faceDistancesToBody, FaceDistanceRow, FLANGE_SPECS, HolderFlange, HOLDER_STYLES, HolderSegment, HolderStyle,
  parseFlange, sanitizeHolderSegment, sanitizeHolderSegments, splitFlange,
} from './toolHolders';

/**
 * Photo-to-holder profile extractor ([R269]): prepares a side photo of a CNC toolholder
 * (JPEG/PNG/WebP/HEIC/HEIF), sends it to the Gemini Interactions API ([C5]), and parses/sanitizes
 * the revolved body segments + spindle flange type ([R287]) for [U89]'s interactive segment editor.
 */

export const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1/interactions';

const MAX_PHOTO_DIMENSION_PX = 1536;
const JPEG_QUALITY = 0.88;
const REENCODE_MIN_BYTES = 1_500_000;

export interface ExtractedHolder {
  name: string;
  /** Spindle flange type ([R287]); undefined when no flange is visible. */
  flange?: HolderFlange;
  style?: HolderStyle;
  /** Body-only segments ordered bottom-up from the holder nose (any flange stripped). */
  segments: HolderSegment[];
}

export interface ExtractHolderFromPhotoOptions {
  base64: string;
  mimeType: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface PreparedPhoto {
  base64: string;
  mimeType: string;
}

interface InteractionContentBlock {
  type: string;
  text?: string;
}

interface InteractionStep {
  type: string;
  content?: InteractionContentBlock[];
}

interface InteractionResponse {
  id?: string;
  status?: string;
  steps?: InteractionStep[];
  outputs?: InteractionContentBlock[];
  error?: { message?: string; code?: number };
}

export const HOLDER_PHOTO_PROMPT = `Analyze this side photo of a CNC toolholder and measure its revolved outer profile in millimetres, listing segments from the spindle flange face downward to the holder nose.

Rules:
1. Exclude any cutting tool (endmill, drill, collet bore) protruding below the holder nose, and exclude the spindle taper and pull stud above the flange.
2. Identify the spindle flange type and return it in "flange" as exactly one of "CAT40", "BT40", "CAT30", "BT30" or "none". Cues: text markings on the holder ("BT40", "CAT40", "MAS403", "BT-30", "CT40") win; a CAT flange (ASME B5.50, inch sizing, 5/8"-11 or 1/2"-13 UNC pull stud) has a thin 15.9 mm flange with a centred V-groove and two through drive slots of different depth, the shallower one carrying the orientation notch: a small round 3/8" spot-face in its floor (no notch in the rim); a BT flange (MAS 403 / JIS, metric M16/M12 pull stud) is symmetric with no orientation notch, a thicker flange (25 mm on BT40, 20 mm on BT30), a V-groove nearer the tool side and drive slots that stop short of the tool-side face with a rounded end. 40-taper flanges are about Ø63 mm, 30-taper flanges about Ø46 mm.
3. Use the flange as the scale calibration reference: CAT40 Ø63.5 × 15.9 mm, BT40 Ø63 × 25 mm, CAT30 Ø46 × 15.9 mm, BT30 Ø46 × 20 mm.
4. Return ONLY the body segments BELOW the flange, ordered from the flange face downward: segment 1 starts at the tool-side face of the flange and the last segment ends at the holder nose. For each segment give "bottomFromFlangeMm": the distance from the flange face to that segment's bottom end, like caliper readings all taken from the flange face (cumulative and strictly increasing; the last value is the body length from the flange face to the nose). "topDiameterMm" is the diameter at the segment's upper end (nearer the flange), "bottomDiameterMm" at its lower end (nearer the nose). Never describe the flange, its V-groove, drive slots or gauge neck as segments.
5. If no flange is visible, set "flange": "none", measure the distances from the top end of the holder body, and estimate dimensions from standard collet/chuck geometry (e.g. ER16 nut Ø28×18 mm, ER20 nut Ø34×19 mm, ER25 nut Ø42×20 mm, ER32 nut Ø50×22.5 mm, Weldon/drill chuck proportions).
6. Model every distinct cylindrical step, taper, chamfer, groove, and nut as clean axisymmetric frustum segments (typically 2 to 8 body segments).
7. Choose a realistic surface finish for each segment from: "nut" (black-oxide collet nut), "steel-nut" (bright steel collet nut), "steel", "dark", "knurled".
8. Choose a concise, descriptive holder name including the flange type (e.g. "CAT40 ER16A", "BT40 Weldon 12", "ER32 Collet Chuck").

Return ONLY raw JSON matching this exact schema (no markdown, no explanation):
{
  "name": "string",
  "flange": "CAT40" | "BT40" | "CAT30" | "BT30" | "none",
  "style": "collet" | "weldon" | "chuck" | "custom",
  "segmentOrder": "flange-down",
  "segments": [
    {
      "bottomFromFlangeMm": 25,
      "topDiameterMm": 44.45,
      "bottomDiameterMm": 32,
      "finish": "steel"
    },
    {
      "bottomFromFlangeMm": 43,
      "topDiameterMm": 28,
      "bottomDiameterMm": 28,
      "finish": "nut"
    }
  ]
}`;

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
};

const SUPPORTED_MIMES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

function extractExtension(fileName: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(fileName.trim());
  return m ? m[1].toLowerCase() : '';
}

function resolveImageMimeType(file: File): { mimeType: string; ext: string } | undefined {
  const ext = extractExtension(file.name || '');
  let rawMime = (file.type || '').trim().toLowerCase();
  if (rawMime == 'image/jpg') rawMime = 'image/jpeg';
  if (SUPPORTED_MIMES.has(rawMime)) {
    return {mimeType: rawMime, ext: ext || (rawMime == 'image/jpeg' ? 'jpg' : rawMime.slice('image/'.length))};
  }
  const fromExt = MIME_BY_EXT[ext];
  if (fromExt) {
    return {mimeType: fromExt, ext};
  }
  return undefined;
}

function readFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.arrayBuffer == 'function') {
    return file.arrayBuffer().then(buf => new Uint8Array(buf));
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error('Could not read photo bytes.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read photo bytes.'));
    reader.readAsArrayBuffer(file);
  });
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer != 'undefined' && typeof Buffer.from == 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

interface ElectronCamImageBridge {
  convertImageToJpeg?: (req: { bytes: Uint8Array; ext?: string }) => Promise<{
    ok?: boolean;
    base64?: string;
    mimeType?: string;
  }>;
}

async function tryDownscaleInBrowser(file: File, rawByteLength: number): Promise<PreparedPhoto | undefined> {
  if (typeof document == 'undefined') return undefined;
  const canvas = document.createElement('canvas');
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    return undefined;
  }
  if (!ctx) return undefined;

  let drawSource: CanvasImageSource | undefined;
  let srcW = 0;
  let srcH = 0;
  let cleanup: (() => void) | undefined;

  try {
    if (typeof createImageBitmap == 'function') {
      const bmp = await createImageBitmap(file);
      drawSource = bmp;
      srcW = bmp.width;
      srcH = bmp.height;
      cleanup = () => { try { bmp.close(); } catch { /* ignore */ } };
    } else if (typeof Image != 'undefined' && typeof URL != 'undefined' && typeof URL.createObjectURL == 'function') {
      const url = URL.createObjectURL(file);
      cleanup = () => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } };
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image decode failed'));
        el.src = url;
      });
      drawSource = img;
      srcW = img.naturalWidth || img.width;
      srcH = img.naturalHeight || img.height;
    }

    if (!drawSource || srcW <= 0 || srcH <= 0) return undefined;

    const maxSide = Math.max(srcW, srcH);
    if (maxSide <= MAX_PHOTO_DIMENSION_PX && rawByteLength <= REENCODE_MIN_BYTES) {
      return undefined;
    }

    const scale = maxSide > MAX_PHOTO_DIMENSION_PX ? MAX_PHOTO_DIMENSION_PX / maxSide : 1;
    const dstW = Math.max(1, Math.round(srcW * scale));
    const dstH = Math.max(1, Math.round(srcH * scale));
    canvas.width = dstW;
    canvas.height = dstH;
    ctx.drawImage(drawSource, 0, 0, dstW, dstH);

    const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    const prefix = 'data:image/jpeg;base64,';
    if (!dataUrl.startsWith(prefix) || dataUrl.length <= prefix.length) {
      return undefined;
    }
    return {
      base64: dataUrl.slice(prefix.length),
      mimeType: 'image/jpeg',
    };
  } catch {
    return undefined;
  } finally {
    cleanup?.();
  }
}

/**
 * Validates a user-selected photo file (JPEG/PNG/WebP/HEIC/HEIF) and returns base64 + MIME type
 * ready for the Gemini Interactions API:
 * - HEIC/HEIF: converts to JPEG (max 1536 px) via Electron macOS `sips` IPC when available,
 *   otherwise sends raw bytes as `image/heic` / `image/heif`.
 * - JPEG/PNG/WebP: downscales large photos to max 1536 px JPEG when canvas decoding works,
 *   falling back gracefully to raw bytes + original MIME type.
 */
export async function preparePhotoForGemini(file: File): Promise<PreparedPhoto> {
  const resolved = resolveImageMimeType(file);
  if (!resolved) {
    throw new Error('Unsupported image format. Choose a JPG, PNG, WebP, or HEIC photo.');
  }

  const bytes = await readFileBytes(file);
  if (bytes.byteLength == 0) {
    throw new Error('Selected photo is empty.');
  }

  if (resolved.mimeType == 'image/heic' || resolved.mimeType == 'image/heif') {
    const bridge: ElectronCamImageBridge | undefined =
        typeof window != 'undefined' ? (window as unknown as { touchncCam?: ElectronCamImageBridge }).touchncCam : undefined;
    if (typeof bridge?.convertImageToJpeg == 'function') {
      try {
        const res = await bridge.convertImageToJpeg({bytes, ext: resolved.ext});
        if (res && res.ok && typeof res.base64 == 'string' && res.base64.length > 0) {
          return {
            base64: res.base64,
            mimeType: res.mimeType || 'image/jpeg',
          };
        }
      } catch {
        // Fall back to sending raw HEIC/HEIF directly to Gemini.
      }
    }
    return {
      base64: uint8ToBase64(bytes),
      mimeType: resolved.mimeType,
    };
  }

  const scaled = await tryDownscaleInBrowser(file, bytes.byteLength);
  if (scaled) return scaled;

  return {
    base64: uint8ToBase64(bytes),
    mimeType: resolved.mimeType,
  };
}

function redactApiKey(message: string, apiKey: string): string {
  const key = apiKey.trim();
  if (!key) return message;
  return message.split(key).join('[REDACTED]');
}

function extractJsonObjectText(rawText: string): string {
  const trimmed = rawText.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    return candidate;
  }
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return candidate.slice(start, end + 1);
  }
  return candidate;
}

/** Flange sizes probed when stripping approximate flange segments ([R287]). */
const FLANGE_SIZES: readonly {od: number; gauge: number; cat: HolderFlange; bt: HolderFlange}[] = [
  {od: 63.25, gauge: 44.45, cat: 'CAT40', bt: 'BT40'},
  {od: 46, gauge: 31.75, cat: 'CAT30', bt: 'BT30'},
];

/**
 * Finds approximate trailing flange segments that Gemini returned despite the prompt ([R287]):
 * an optional gauge neck (≈ gauge Ø, ≤ 6 mm) above a contiguous stack 12–30 mm tall whose
 * diameters stay within the flange OD band, with at least one body segment below. When no flange
 * type was declared, the stack must also contain a V-groove (a narrower segment between two
 * full-OD ones). Returns the body and the flange inferred from the stack height (BT flanges are
 * thicker than CAT ones), or undefined.
 */
function findApproximateFlange(segments: HolderSegment[], declared?: HolderFlange):
    { body: HolderSegment[]; flange: HolderFlange } | undefined {
  const sizes = declared
      ? FLANGE_SIZES.filter(s => s.cat == declared || s.bt == declared)
      : FLANGE_SIZES;
  for (const size of sizes) {
    const end = segments.length;
    if (end < 2) return undefined;
    const last = segments[end - 1];
    const hasGaugeNeck = end >= 3 && last.heightMm <= 6
        && Math.abs(last.bottomDiameterMm - size.gauge) <= 2.5
        && Math.abs(last.topDiameterMm - size.gauge) <= 2.5;
    const flangeEnd = hasGaugeNeck ? end - 1 : end;
    let start = flangeEnd;
    let height = 0;
    let sawOuter = false;
    const stack: HolderSegment[] = [];
    while (start > 1) {
      const s = segments[start - 1];
      const minD = Math.min(s.bottomDiameterMm, s.topDiameterMm);
      const maxD = Math.max(s.bottomDiameterMm, s.topDiameterMm);
      // 0.8: BT V-grooves bottom out at Ø53 / Ø38 (0.84 / 0.83 of the flange Ø)
      if (minD < size.od * 0.8 || maxD > size.od + 2.5 || height + s.heightMm > 30) break;
      if (maxD >= size.od - 1.5) sawOuter = true;
      height += s.heightMm;
      stack.unshift(s);
      start--;
    }
    if (!sawOuter || start >= flangeEnd || height < 12) continue;
    const full = (s: HolderSegment) => Math.min(s.bottomDiameterMm, s.topDiameterMm) >= size.od - 1.5;
    const groove = stack.some((s, i) => !full(s) && stack.slice(0, i).some(full) && stack.slice(i + 1).some(full));
    if (!declared && !groove) continue;
    // CAT flanges are 15.9 mm thick; BT flanges 20 mm (30 taper) / 25 mm (40 taper).
    const btThreshold = (FLANGE_SPECS[size.cat].flangeThicknessMm + FLANGE_SPECS[size.bt].flangeThicknessMm) / 2;
    const flange = declared ?? (height > btThreshold ? size.bt : size.cat);
    return {body: segments.slice(0, start), flange};
  }
  return undefined;
}

const MAX_FACE_ROWS = 32;

/**
 * True when Gemini answered in the flange-down format ([R269]): `segmentOrder: "flange-down"` or
 * any segment carrying `bottomFromFlangeMm`. Otherwise segments are the older bottom-up
 * `heightMm` list.
 */
function isFlangeDownFormat(obj: Record<string, unknown>): boolean {
  if (typeof obj.segmentOrder == 'string' && obj.segmentOrder.trim().toLowerCase() == 'flange-down') return true;
  return Array.isArray(obj.segments) && obj.segments.some(s =>
    !!s && typeof s == 'object' && (s as Record<string, unknown>).bottomFromFlangeMm !== undefined);
}

/**
 * Converts flange-down rows (`bottomFromFlangeMm`, diameters, finish) to bottom-up segments
 * ([R269], [R290]). Invalid rows are dropped; rows are ordered by distance and a repeated distance
 * is dropped, so the segments always stack.
 */
function flangeDownRowsToSegments(raw: unknown): HolderSegment[] {
  if (!Array.isArray(raw)) return [];
  const rows: FaceDistanceRow[] = [];
  for (const item of raw) {
    if (rows.length >= MAX_FACE_ROWS) break;
    if (!item || typeof item != 'object') continue;
    const r = item as Record<string, unknown>;
    // Reuse the segment sanitizer for the distance (> 0, ≤ 1000 mm), diameters and finish.
    const seg = sanitizeHolderSegment({...r, heightMm: r.bottomFromFlangeMm});
    if (!seg) continue;
    rows.push({
      bottomFromFaceMm: seg.heightMm, bottomDiameterMm: seg.bottomDiameterMm, topDiameterMm: seg.topDiameterMm,
      ...(seg.finish ? {finish: seg.finish} : {}),
    });
  }
  rows.sort((a, b) => a.bottomFromFaceMm - b.bottomFromFaceMm);
  const stacked = rows.filter((r, i) => i == 0 || r.bottomFromFaceMm > rows[i - 1].bottomFromFaceMm);
  return faceDistancesToBody(stacked) ?? [];
}

/** Flange type named in a holder name such as `BT40 ER16` or `CAT-30 Weldon`. */
function flangeFromName(name: string): HolderFlange | undefined {
  const m = name.toUpperCase().match(/\b(CAT|CT|BT)[\s-]?(30|40)\b/);
  if (!m) return undefined;
  return parseFlange(`${m[1] == 'BT' ? 'BT' : 'CAT'}${m[2]}`);
}

/**
 * Parses and sanitizes the JSON returned by Gemini for a toolholder photo.
 * Extracts JSON even when wrapped in markdown fences, accepts flange-down `bottomFromFlangeMm` rows
 * or legacy bottom-up `heightMm` segments, strips exact or approximate flange segments
 * into `flange` + body-only `segments` ([R287]), and throws a clear error when no valid body segment
 * exists.
 */
export function parseHolderPhotoResponse(rawText: string): ExtractedHolder {
  if (!rawText || typeof rawText != 'string') {
    throw new Error('Photo analysis returned an empty response.');
  }

  const jsonText = extractJsonObjectText(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Could not parse holder profile JSON from Gemini response.');
  }

  if (!parsed || typeof parsed != 'object' || Array.isArray(parsed)) {
    throw new Error('Photo analysis returned an invalid holder profile.');
  }

  const obj = parsed as Record<string, unknown>;
  const rawName = typeof obj.name == 'string' ? obj.name.trim().slice(0, 60) : '';
  // Flange-down rows (current prompt) or bottom-up `heightMm` segments (older responses).
  const sanitized = sanitizeHolderSegments(isFlangeDownFormat(obj) ? flangeDownRowsToSegments(obj.segments) : obj.segments);
  // Declared flange: the "flange" enum, the legacy "cat40" flag, or a type named in the holder name.
  const declaredRaw = typeof obj.flange == 'string' ? obj.flange.trim().toLowerCase() : '';
  const declared = parseFlange(obj.flange)
      ?? (obj.cat40 === true ? 'CAT40' : undefined)
      ?? (declaredRaw == 'none' ? undefined : flangeFromName(rawName));
  const exact = splitFlange(sanitized);
  let body = exact.body;
  let flange = exact.flange ?? declared;
  if (!exact.flange) {
    const approx = findApproximateFlange(exact.body, declared);
    if (approx) {
      body = approx.body;
      flange = approx.flange;
    }
  }

  if (body.length == 0) {
    throw new Error('Photo analysis did not return any valid holder body segments.');
  }

  const name = rawName || 'Photo holder';

  const styleRaw = typeof obj.style == 'string' ? obj.style.trim().toLowerCase() : undefined;
  const style = styleRaw && (HOLDER_STYLES as readonly string[]).includes(styleRaw)
      ? styleRaw as HolderStyle
      : undefined;

  return {
    name,
    ...(flange ? {flange} : {}),
    ...(style ? {style} : {}),
    segments: body,
  };
}

function extractModelText(data: InteractionResponse): string {
  const texts: string[] = [];
  if (Array.isArray(data.steps)) {
    for (const step of data.steps) {
      if (step.type != 'model_output' || !Array.isArray(step.content)) continue;
      for (const block of step.content) {
        if (block.type == 'text' && typeof block.text == 'string' && block.text.length > 0) {
          texts.push(block.text);
        }
      }
    }
  }
  if (texts.length == 0 && Array.isArray(data.outputs)) {
    for (const block of data.outputs) {
      if (block.type == 'text' && typeof block.text == 'string' && block.text.length > 0) {
        texts.push(block.text);
      }
    }
  }
  return texts.join('\n').trim();
}

/**
 * Calls the Gemini Interactions API (`v1/interactions`, [C5]) with a toolholder side photo
 * and returns the sanitized extracted holder profile. Never exposes `apiKey` in errors ([R100]).
 */
export async function extractHolderFromPhoto(opts: ExtractHolderFromPhotoOptions): Promise<ExtractedHolder> {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new Error('Add a Gemini API key in Preferences to import a holder from a photo.');
  }
  if (!opts.base64) {
    throw new Error('Selected photo is empty.');
  }
  if (opts.signal?.aborted) {
    throw new DOMException('Cancelled', 'AbortError');
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const body = {
    model: opts.model,
    generation_config: {
      thinking_level: 'medium',
    },
    input: [
      {
        type: 'text',
        text: HOLDER_PHOTO_PROMPT,
      },
      {
        type: 'image',
        data: opts.base64,
        mime_type: opts.mimeType,
      },
    ],
  };

  let resp: Response;
  try {
    resp = await fetchImpl(GEMINI_INTERACTIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted || (err instanceof Error && err.name == 'AbortError')) {
      throw err;
    }
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(redactApiKey(raw || 'Gemini request failed.', apiKey));
  }

  let data: InteractionResponse;
  try {
    data = (await resp.json()) as InteractionResponse;
  } catch {
    if (!resp.ok) {
      throw new Error(`Gemini request failed (HTTP ${resp.status}).`);
    }
    throw new Error('Invalid JSON response from Gemini.');
  }

  if (!resp.ok) {
    const rawMsg = data.error?.message || `Gemini request failed (HTTP ${resp.status}).`;
    throw new Error(redactApiKey(rawMsg, apiKey));
  }

  const text = extractModelText(data);
  if (!text) {
    throw new Error('Gemini returned no holder profile.');
  }

  return parseHolderPhotoResponse(text);
}
