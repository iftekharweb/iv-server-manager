'use strict';

// Generates assets/icon.ico + assets/icon.png — a simple 256x256 32bpp icon (dark
// tile + accent terminal chevron ">_") with no external deps. Run: node scripts/gen-icon.js
const fs = require('fs');
const path = require('path');

const SIZE = 256;
const bg = [0x14, 0x12, 0x12]; // BGR of #12141a-ish
const accent = [0xff, 0x8c, 0x5b]; // BGR of #5b8cff

// BGRA pixel buffer, rows bottom-to-top (BMP convention).
const px = Buffer.alloc(SIZE * SIZE * 4);
function set(x, y, c) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const row = SIZE - 1 - y; // flip vertically
  const i = (row * SIZE + x) * 4;
  px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = 0xff;
}

// Fill background with a rounded look (simple square fill here).
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) set(x, y, bg);
}

// Thick line helper.
function line(x0, y0, x1, y1, w, c) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  for (let s = 0; s <= steps; s++) {
    const t = steps === 0 ? 0 : s / steps;
    const x = Math.round(x0 + (x1 - x0) * t);
    const y = Math.round(y0 + (y1 - y0) * t);
    for (let dx = -w; dx <= w; dx++)
      for (let dy = -w; dy <= w; dy++) set(x + dx, y + dy, c);
  }
}

// Chevron ">"
line(70, 80, 140, 128, 7, accent);
line(140, 128, 70, 176, 7, accent);
// Underscore "_"
line(150, 175, 200, 175, 7, accent);

// --- assemble ICO ---
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0); // reserved
header.writeUInt16LE(1, 2); // type = icon
header.writeUInt16LE(1, 4); // count

const dib = Buffer.alloc(40);
dib.writeUInt32LE(40, 0); // header size
dib.writeInt32LE(SIZE, 4); // width
dib.writeInt32LE(SIZE * 2, 8); // height (image + mask)
dib.writeUInt16LE(1, 12); // planes
dib.writeUInt16LE(32, 14); // bpp
// rest zero (BI_RGB)

const maskRowBytes = Math.ceil(SIZE / 32) * 4;
const mask = Buffer.alloc(maskRowBytes * SIZE); // all zero = fully opaque

const imageData = Buffer.concat([dib, px, mask]);

const dir = Buffer.alloc(16);
dir.writeUInt8(0, 0); // width 0 => 256
dir.writeUInt8(0, 1); // height 0 => 256
dir.writeUInt8(0, 2); // palette
dir.writeUInt8(0, 3); // reserved
dir.writeUInt16LE(1, 4); // planes
dir.writeUInt16LE(32, 6); // bpp
dir.writeUInt32LE(imageData.length, 8); // bytes
dir.writeUInt32LE(6 + 16, 12); // offset

const ico = Buffer.concat([header, dir, imageData]);
const outDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log('Wrote assets/icon.ico', ico.length, 'bytes');

// --- assemble PNG (Linux/macOS can't read .ico) from the same pixels ---
const zlib = require('zlib');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // color type RGBA
// compression / filter / interlace = 0

// PNG rows are top-to-bottom RGBA, each prefixed by a filter byte (0 = none).
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  const srcRow = SIZE - 1 - y; // px is stored bottom-to-top
  const o = y * (SIZE * 4 + 1);
  for (let x = 0; x < SIZE; x++) {
    const s = (srcRow * SIZE + x) * 4;
    const d = o + 1 + x * 4;
    raw[d] = px[s + 2]; raw[d + 1] = px[s + 1]; raw[d + 2] = px[s]; raw[d + 3] = px[s + 3];
  }
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
fs.writeFileSync(path.join(outDir, 'icon.png'), png);
console.log('Wrote assets/icon.png', png.length, 'bytes');
