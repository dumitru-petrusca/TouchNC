import {phoneCaptureBridge, phonePhotoToFile} from './phoneCapture';

describe('[R285] [C9] renderer phone capture bridge', () => {
  afterEach(() => {
    delete (window as any).touchncPhoneCapture;
  });

  test('[R285] [E253] absent outside Electron or when the preload bridge is incomplete', () => {
    expect(phoneCaptureBridge()).toBeUndefined();
    (window as any).touchncPhoneCapture = {start: jest.fn()};
    expect(phoneCaptureBridge()).toBeUndefined();
    (window as any).touchncPhoneCapture = {start: jest.fn(), stop: jest.fn(), onPhoto: jest.fn()};
    expect(phoneCaptureBridge()).toBeUndefined();  // no rotate (New link)
    const bridge = {start: jest.fn(), rotate: jest.fn(), stop: jest.fn(), onPhoto: jest.fn()};
    (window as any).touchncPhoneCapture = bridge;
    expect(phoneCaptureBridge()).toBe(bridge);
  });

  test('[R285] received photos become Files with name, type and bytes', async () => {
    const bytes = new Uint8Array([9, 1, 2, 3, 4, 9]);
    const file = phonePhotoToFile({name: 'phone-20261223-182431.jpg', mime: 'image/jpeg', bytes: bytes.subarray(1, 5)});
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe('phone-20261223-182431.jpg');
    expect(file.type).toBe('image/jpeg');
    expect(file.size).toBe(4);
    const fromBuffer = phonePhotoToFile({name: '', mime: '', bytes: new Uint8Array([1, 2]).buffer});
    expect(fromBuffer.name).toBe('phone-photo.jpg');
    expect(fromBuffer.type).toBe('image/jpeg');
    expect(fromBuffer.size).toBe(2);
  });
});
