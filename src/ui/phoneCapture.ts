/**
 * Renderer side of the Electron phone capture bridge (`window.touchncPhoneCapture`, [R285], [C3]):
 * the main process runs a LAN upload page for holder photos taken with a phone and forwards each
 * upload here. Absent in a plain browser.
 */

export interface PhonePhoto {
  name: string;
  mime: string;
  bytes: Uint8Array | ArrayBuffer;
}

export type PhoneCaptureStart =
    | { ok: true; url: string; addresses?: string[] }
    | { ok: false; error: string };

export interface PhoneCaptureBridge {
  start(): Promise<PhoneCaptureStart>;
  stop(): Promise<unknown>;
  /** Subscribes to received photos; returns the unsubscribe function. */
  onPhoto(callback: (photo: PhonePhoto) => void): () => void;
}

/** The preload bridge, or `undefined` outside Electron. */
export function phoneCaptureBridge(): PhoneCaptureBridge | undefined {
  const b = typeof window != 'undefined'
      ? (window as unknown as { touchncPhoneCapture?: Partial<PhoneCaptureBridge> }).touchncPhoneCapture
      : undefined;
  return b && typeof b.start == 'function' && typeof b.stop == 'function' && typeof b.onPhoto == 'function'
      ? b as PhoneCaptureBridge
      : undefined;
}

/** A received phone photo as a `File` for the regular photo import ([R269]). */
export function phonePhotoToFile(photo: PhonePhoto): File {
  const raw = photo.bytes;
  const bytes = ArrayBuffer.isView(raw)
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : new Uint8Array(raw ?? new ArrayBuffer(0));
  return new File([bytes], photo.name || 'phone-photo.jpg', {type: photo.mime || 'image/jpeg'});
}
