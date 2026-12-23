import {encodeQr, qrCodewords, qrDataCodewords, qrFormatBits, qrPenalty, qrToSvg, rsRemainder, QrOptions} from './qrCode';

/** Hex rows (MSB = leftmost module) of a QR matrix. */
function toHexRows(modules: boolean[][]): string {
  return modules.map(row => {
    const bits = row.map(c => (c ? '1' : '0')).join('');
    const padded = bits + '0'.repeat((4 - bits.length % 4) % 4);
    let hex = '';
    for (let i = 0; i < padded.length; i += 4) hex += parseInt(padded.slice(i, i + 4), 2).toString(16);
    return hex + ' ';
  }).join('');
}

// Reference symbols generated with segno 1.6.6 (BSD-licensed Python QR encoder, ISO/IEC 18004):
// segno.make(text, error=ec, mode='byte', version=v, mask=m, boost_error=False, micro=False), with
// its pad-bit step following ISO/IEC 18004 7.4.10 (no pad bits on a codeword boundary; segno 1.6.6
// appends a whole zero byte there, valid but non-canonical).
const REFERENCE: { text: string, opts: QrOptions, version: number, mask: number, rows: string }[] = [
  {
    text: 'hello',
    opts: {ecLevel: 'M'}, version: 1, mask: 7,
    rows:
      'fe63f8 826208 ba4ae8 ba32e8 ba6ae8 829a08 feabf8 001800 96c500 2c2218 1bcc68 ec9058 '
      + '6b2a80 00d1a8 fe2570 82bd80 ba1388 bad178 ba68a8 826600 fef950 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M'}, version: 4, mask: 2,
    rows:
      'fe4e57bf8 82572ca08 baa52d2e8 baeb682e8 bab113ae8 82f92ca08 feaaaabf8 00e29d000 '
      + 'be35e83e0 7d7255f78 e239a40a0 944a96ce0 925058dd0 6882b3278 6a85e2070 8de9bc5a0 '
      + '3fbf681c8 0dc817f78 cba1a88a0 b02e152f8 af6749cc0 80f4b7368 aa296cb10 9d098e5a0 '
      + '82dd68fd8 0096948b8 fe5fe1aa0 82fcb68a8 baf848fc0 bae2b21f8 baa782f40 82342c1a0 '
      + 'fe8b69fd0 ',
  },
  {
    text: 'TouchNC · Holder photo ✓',
    opts: {ecLevel: 'L'}, version: 2, mask: 2,
    rows:
      'fe283f8 82a1208 ba082e8 baefae8 ba42ae8 82d9a08 feaabf8 0071800 fbdf550 25acc90 d2a1698 '
      + '4c99c10 7f67270 d88c9c0 a33f238 8883a08 a336ff8 00cb8f8 febaad8 8258890 baaffc0 ba94eb8 '
      + 'badea68 82eb988 fecc258 ',
  },
  {
    text: 'http://10.0.0.7:49152/c/ffffffffffffffffffffffffffffffff?xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
    opts: {ecLevel: 'M', minVersion: 7}, version: 7, mask: 2,
    rows:
      'fe025052cbf8 825b87fdd208 bafaa97fd2e8 bad36f211ae8 ba81dffe3ae8 82f628808208 '
      + 'feaaaaaaabf8 00fe68c9c000 be0b3fd353e0 b02e768659f8 6379e574eb90 c1d1184084e0 '
      + 'ca7ceb336208 38b79d429d18 d36d19b363b0 313634aefae0 2bcce0045048 3953c8520d18 '
      + '86dd9ffc3fb0 6ca6b01febe0 7fd3efc15fc8 78bbc89e18e8 1ac04ac0bab0 98e89889a8e8 '
      + 'efc94fb36fd0 d08e3f864868 563c403cb590 759ebed49678 c6a10d296e88 109c22dc8f18 '
      + 'eb02cfab7930 68cca4a9f360 eec389804cc8 b4025ad29218 0a3a637da530 794527fffbe0 '
      + '9b603fa14fc8 00eb58fe18e8 fe273a80bab0 82aa98e9d8e8 bad0aff35fd0 bafffad652e8 '
      + 'baeb1c24f810 8250a8428d60 feea77b76790 ',
  },
  {
    text: 'http://172.20.4.100:60000/c/a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
    opts: {ecLevel: 'M', minVersion: 10}, version: 10, mask: 2,
    rows:
      'fe7d288327b73f8 8248f3d450c1208 baeaeeeb5a3f2e8 bac5fab60b652e8 bacbc57f582d2e8 '
      + '82927c620f7a208 feaaaaaaaaaabf8 00d5e1222740800 be0f6c3fea9abe0 d965a982afcd7b8 '
      + '9f40d3d7c8ba0e0 ed24fe853835030 2f0a4ad02d61d60 bd44b5651830848 723bc4326d67d10 '
      + '704eab722ee2ac0 5b20318ff33f338 54dbf89aa72a820 329e23cfd11db78 49b7aec4d82c8a8 '
      + '0ab2c2b10d71578 ed1acd655874d10 772390320d01b20 edde3f722d4af70 cb03558ff286ac0 '
      + 'add12e9ea1c37a0 dfd333bfd6a4ff8 28b64ae350358e8 ca8d0d2a0d67a98 e8f91aa348358c8 '
      + '2ff9adbe0d67f90 2c2d54e84f448d0 aa4cc1fdb298020 f89800c0c7ccd38 3fab6da5f0ba860 '
      + '48f8e29358d4520 b72a10920d01f60 4d08532f59352d0 7a12381a0d41f80 d5074b2faf3b0d0 '
      + '071b9d8472e67a0 286928b127b2e60 a70239c450c4038 e9264ab3583db68 4f28c29209600d8 '
      + '586f672f582d430 a6b95e1a0f61160 f83a7d6e3742e30 02736c7fea9efc0 00dbd1e2afcd8b8 '
      + 'fe4849abc8baae0 82fa7ae339348b0 baade4fe2d60fe0 bab2e9031830840 bae040166d67500 '
      + '825145422ea2040 fef09595f37f530 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M', mask: 0}, version: 4, mask: 0,
    rows:
      'fe2dd9bf8 82cb5d208 ba46a32e8 ba7719ae8 bad29dae8 82655d208 feaaaabf8 007eec800 '
      + 'aa5666090 b86e24308 dada2a328 5156e7090 aab3d6e58 ad9ec2e08 52666c3f8 48f5cd9d0 '
      + '075ce6240 c8d466308 f34226b28 753264e88 9784c7f48 45e8c6f18 92cae2898 5815ff9d0 '
      + 'ba3ee6fd0 008ae58c8 fe3c6faa8 8260c78d8 ba9bc6fc8 ba7ec3d88 bac40ccc8 82285ddd0 '
      + 'fee8e7c58 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M', mask: 1}, version: 4, mask: 1,
    rows:
      'fef88cbf8 821e08208 ba93f62e8 ba224cae8 ba07c8ae8 82b008208 feaaaabf8 002bb9800 '
      + 'a30333128 ed3b71658 8f8f7f678 0403b25c0 ffe683b08 f8cb97b58 0733396a8 1da098c80 '
      + '5209b3710 9d8133658 a61773e78 206731bd8 c2d192a18 10bd93a48 c79fb7dc8 0d40aac80 '
      + 'ef6bb3f80 00dfb0898 fee93aaf8 823592888 ba4e93f98 ba2b968d8 ba9159998 827d08880 '
      + 'febdb2908 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M', mask: 2}, version: 4, mask: 2,
    rows:
      'fe4e57bf8 82572ca08 baa52d2e8 baeb682e8 bab113ae8 82f92ca08 feaaaabf8 00e29d000 '
      + 'be35e83e0 7d7255f78 e239a40a0 944a96ce0 925058dd0 6882b3278 6a85e2070 8de9bc5a0 '
      + '3fbf681c8 0dc817f78 cba1a88a0 b02e152f8 af6749cc0 80f4b7368 aa296cb10 9d098e5a0 '
      + '82dd68fd8 0096948b8 fe5fe1aa0 82fcb68a8 baf848fc0 bae2b21f8 baa782f40 82342c1a0 '
      + 'fe8b69fd0 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M', mask: 3}, version: 4, mask: 3,
    rows:
      'fece57bf8 828c41208 ba489bae8 baeb682e8 ba6a7e2e8 82149a208 feaaaabf8 00b9f0800 '
      + 'b7585ea58 7d7255f78 56e2c9bc8 4d2720150 925058dd0 dc59de910 b3e854dc0 8de9bc5a0 '
      + '8b6405aa0 d4a5a12c8 cba1a88a0 04f578990 760aff170 80f4b7368 1ef201078 446438810 '
      + '82dd68fd8 00cdf98d0 feb257a90 82fcb68a8 ba2325fa8 ba8f04c48 baa782f40 826f41ac8 '
      + 'fee6df260 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M', mask: 4}, version: 4, mask: 4,
    rows:
      'fe894bbf8 821030a08 ba1dceae8 bad38bae8 baf60fae8 82be30a08 feaaaabf8 00da7e800 '
      + '8bf2f47c8 0cb549860 6e0147840 187275400 e39744ac8 1945af560 e6bd01890 01d15fd40 '
      + '4e78746d0 7c0f0b860 47994b040 3c16f6a18 dea055bd8 f133ab470 26118f3f0 11316dd40 '
      + 'f31a74fc0 00d1888a0 fee702ac0 8244558c8 babf54fd8 ba25ae6e0 ba1f617a0 820ccf940 '
      + 'fecc758c8 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M', mask: 5}, version: 4, mask: 5,
    rows:
      'fe788cbf8 829628a08 baa52d2e8 ba88e62e8 ba3113ae8 823828a08 feaaaabf8 00a399000 '
      + '82b5e8670 4591dbcf0 e239a40a0 840b92de0 ffe683b08 78c3b7378 6a85e2070 b50a32628 '
      + '3fbf681c8 1d8913e78 a61773e78 a06f113f8 af6749cc0 b817390e0 aa296cb10 8d488a4a0 '
      + 'ef6bb3f80 00d7908b8 fe5fe1aa0 821f388a0 ba7848fc0 ba23b60f8 ba1159998 8275280a0 '
      + 'fe8b69fd0 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M', mask: 6}, version: 4, mask: 6,
    rows:
      'fef88cbf8 829030a08 ba81bf2e8 ba08e62e8 baa35aae8 8208eba08 feaaaabf8 002581000 '
      + '9f917a4b8 4591dbcf0 c6abed2e8 883b51d20 ffe683b08 1945af560 23a1704e0 b50a32628 '
      + '1b2d21380 11b9d0eb8 a61773e78 c1e9095e0 e643db850 b817390e0 8ebb25958 817849460 '
      + 'ef6bb3f80 00d1888a0 fefb73ab0 829f388a0 baea01f88 ba9375038 ba1159998 8273306b8 '
      + 'feaffbb40 ',
  },
  {
    text: 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef',
    opts: {ecLevel: 'M', mask: 7}, version: 4, mask: 7,
    rows:
      'fe2dd9bf8 826fcf208 ba54ea2e8 ba7719ae8 ba760fae8 82f714208 feaaaabf8 005a7e800 '
      + '96c42f500 b86e24308 93feb87b8 75c4ae2d8 aab3d6e58 e4ba50a98 76f4251b0 48f5cd9d0 '
      + '4e78746d0 ec462f140 f34226b28 3c16f6a18 b3168ed00 45e8c6f18 dbee70c08 7c87b6b98 '
      + 'ba3ee6fd0 00ae778d8 fe2e26ae0 82e0c78d8 ba3f54fd8 baec8afc0 ba440ccc8 820ccf940 '
      + 'fefaaee10 ',
  },
];

describe('[R285] QR encoder (src/ui/qrCode.ts)', () => {
  test.each(REFERENCE.map((r, i) => [i, r] as const))(
      '[R285] reference symbol %i matches segno module-for-module', (_i, ref) => {
        const qr = encodeQr(ref.text, ref.opts);
        expect(qr.version).toBe(ref.version);
        expect(qr.mask).toBe(ref.mask);
        expect(qr.size).toBe(ref.version * 4 + 17);
        expect(toHexRows(qr.modules)).toBe(ref.rows);
      });

  test('[R285] Reed-Solomon codewords match the ISO/IEC 18004 Annex I example (01234567, 1-M)', () => {
    const data = [0x10, 0x20, 0x0C, 0x56, 0x61, 0x80, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11];
    expect(rsRemainder(data, 10)).toEqual([0xA5, 0x24, 0xD4, 0xC1, 0xED, 0x36, 0xC7, 0x87, 0x2C, 0x55]);
  });

  test('[R285] format bits match the published table', () => {
    expect(qrFormatBits('M', 0).toString(2).padStart(15, '0')).toBe('101010000010010');
    expect(qrFormatBits('M', 5).toString(2).padStart(15, '0')).toBe('100000011001110');
    expect(qrFormatBits('L', 0).toString(2).padStart(15, '0')).toBe('111011111000100');
    expect(qrFormatBits('L', 4).toString(2).padStart(15, '0')).toBe('110011000101111');
  });

  test('[R285] byte-mode data codewords: header, count, terminator and 0xEC/0x11 padding', () => {
    expect(qrDataCodewords(1, 'M')).toBe(16);
    expect(qrDataCodewords(5, 'M')).toBe(86);
    expect(qrDataCodewords(10, 'L')).toBe(274);
    const cw = qrCodewords('A', 1, 'M');
    expect(cw.length).toBe(26);
    // 0100 00000001 01000001 0000 -> 0x40 0x14 0x10, then padding
    expect(cw.slice(0, 16)).toEqual([0x40, 0x14, 0x10, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11, 0xEC, 0x11, 0xEC]);
  });

  test('[R285] finder patterns, timing patterns and dark module are in place', () => {
    const qr = encodeQr('http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef');
    const n = qr.size;
    for (const [ox, oy] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 7; x++) {
          const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
          expect(qr.modules[oy + y][ox + x]).toBe(d != 2);
        }
      }
    }
    for (let i = 8; i < n - 8; i++) {
      expect(qr.modules[6][i]).toBe(i % 2 == 0);
      expect(qr.modules[i][6]).toBe(i % 2 == 0);
    }
    expect(qr.modules[n - 8][8]).toBe(true);
  });

  test('[R285] picks the lowest-penalty mask and rejects text beyond version 10', () => {
    const url = 'http://192.168.1.23:51234/c/0123456789abcdef0123456789abcdef';
    const best = encodeQr(url);
    for (let mask = 0; mask < 8; mask++) {
      expect(qrPenalty(encodeQr(url, {mask}).modules)).toBeGreaterThanOrEqual(qrPenalty(best.modules));
    }
    expect(() => encodeQr('x'.repeat(400))).toThrow('Text too long for QR code');
  });

  test('[R285] SVG has a white quiet zone, black modules and an escaped label', () => {
    const qr = encodeQr('hello');
    const svg = qrToSvg(qr, {label: 'a<b'});
    expect(svg).toContain('viewBox="0 0 29 29"');
    expect(svg).toContain('<rect width="29" height="29" fill="#fff"/>');
    expect(svg).toContain('fill="#000"');
    expect(svg).toContain('aria-label="a&#60;b"');
    expect(svg).toMatch(/d="M4 4h7v1h-7z/);  // top-left finder row
  });
});
