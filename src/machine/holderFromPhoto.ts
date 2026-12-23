import {
  HOLDER_STYLES, HolderSegment, HolderStyle, sanitizeHolderSegments, splitCat40Flange,
} from './toolHolders';

/**
 * Photo-to-holder profile extractor ([R269]): prepares a side photo of a CNC toolholder
 * (JPEG/PNG/WebP/HEIC/HEIF), sends it to the Gemini Interactions API ([C5]), and parses/sanitizes
 * the revolved body segments + CAT40 V-flange flag for [U89]'s interactive segment editor.
 */

export const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1/interactions';

const MAX_PHOTO_DIMENSION_PX = 1536;
const JPEG_QUALITY = 0.88;
const REENCODE_MIN_BYTES = 1_500_000;

export interface ExtractedHolder {
  name: string;
  cat40: boolean;
  style?: HolderStyle;
  /** Body-only segments ordered bottom-up from the holder nose (CAT40 flange stripped when `cat40` is true). */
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

export const HOLDER_PHOTO_PROMPT = `Analyze this side photo of a CNC toolholder and measure its revolved outer profile in millimetres, ordered bottom-up from the holder nose toward the spindle.

Rules:
1. Exclude any cutting tool (endmill, drill, collet bore) protruding below the holder nose, and exclude the spindle taper and pull stud above the flange.
2. If a CAT40 V-flange is visible, use its exact ASME B5.50 outer diameter (63.55 mm / 2.502 in) and flange thickness (15.88 mm / 0.625 in) as the scale calibration reference, set "cat40": true, and return ONLY the body segments BELOW the CAT40 V-flange (bottom-up from the holder nose to the underside of the CAT40 flange).
3. If no CAT40 V-flange is visible, set "cat40": false and estimate dimensions from standard collet/chuck geometry (e.g. ER16 nut Ø28×18 mm, ER20 nut Ø34×19 mm, ER25 nut Ø42×20 mm, ER32 nut Ø50×22.5 mm, Weldon/drill chuck proportions).
4. Model every distinct cylindrical step, taper, chamfer, groove, and nut as clean axisymmetric frustum segments (typically 2 to 8 body segments).
5. Choose a realistic surface finish for each segment from: "nut", "steel", "dark", "knurled".
6. Choose a concise, descriptive holder name (e.g. "CAT40 ER16A", "CAT40 Weldon 1/2\\"", "ER32 Collet Chuck").

Return ONLY raw JSON matching this exact schema (no markdown, no explanation):
{
  "name": "string",
  "cat40": true,
  "style": "collet" | "weldon" | "chuck" | "custom",
  "segments": [
    {
      "heightMm": 18,
      "bottomDiameterMm": 28,
      "topDiameterMm": 28,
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

/**
 * Strips an approximate trailing CAT40 V-flange (e.g. Ø63.55×15.88 or approximate V-groove +
 * optional Ø44.45 gauge neck) if Gemini included one despite `"cat40": true`.
 */
function stripApproximateTrailingCat40Flange(segments: HolderSegment[]): HolderSegment[] {
  if (segments.length < 2) return segments;
  const end = segments.length;

  // Optional trailing spindle gauge neck (~Ø44.45 mm, height <= 6 mm) directly above the V-flange.
  const last = segments[end - 1];
  const hasGaugeNeck = end >= 3
      && last.heightMm <= 6
      && last.bottomDiameterMm >= 42.5 && last.bottomDiameterMm <= 46.5
      && last.topDiameterMm >= 42.5 && last.topDiameterMm <= 46.5;
  const flangeEnd = hasGaugeNeck ? end - 1 : end;

  // Walk backward across contiguous V-flange segments (~Ø54–65 mm) totaling 12–21 mm height,
  // requiring at least one segment with OD ~63.55 mm (62–65 mm) and at least one body segment below.
  let flangeStart = flangeEnd;
  let flangeHeight = 0;
  let sawOuterFlange = false;
  while (flangeStart > 1) {
    const s = segments[flangeStart - 1];
    const minD = Math.min(s.bottomDiameterMm, s.topDiameterMm);
    const maxD = Math.max(s.bottomDiameterMm, s.topDiameterMm);
    if (minD >= 53 && maxD <= 65.5 && flangeHeight + s.heightMm <= 21) {
      if (maxD >= 62 && maxD <= 65.5) sawOuterFlange = true;
      flangeHeight += s.heightMm;
      flangeStart--;
    } else {
      break;
    }
  }

  if (sawOuterFlange && flangeStart < flangeEnd && flangeStart >= 1 && flangeHeight >= 12 && flangeHeight <= 21) {
    return segments.slice(0, flangeStart);
  }
  return segments;
}

/**
 * Parses and sanitizes the JSON returned by Gemini for a toolholder photo.
 * Extracts JSON even when wrapped in markdown fences, strips CAT40 flange segments into
 * `cat40: true` + body-only `segments`, and throws a clear error when no valid body segment exists.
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
  const sanitized = sanitizeHolderSegments(obj.segments);
  const split = splitCat40Flange(sanitized);
  const cat40 = obj.cat40 === true || split.cat40;
  const body = (!split.cat40 && cat40)
      ? stripApproximateTrailingCat40Flange(split.body)
      : split.body;

  if (body.length == 0) {
    throw new Error('Photo analysis did not return any valid holder body segments.');
  }

  const rawName = typeof obj.name == 'string' ? obj.name.trim().slice(0, 60) : '';
  const name = rawName || 'Photo holder';

  const styleRaw = typeof obj.style == 'string' ? obj.style.trim().toLowerCase() : undefined;
  const style = styleRaw && (HOLDER_STYLES as readonly string[]).includes(styleRaw)
      ? styleRaw as HolderStyle
      : undefined;

  return {
    name,
    cat40,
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
