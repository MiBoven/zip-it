/* Zip-It test fixtures — hand-built RAR archives with known content.
 *
 * We have no rar.exe/WinRAR to generate RARs, so for the formats we CAN encode
 * losslessly (stored, method 0x30) we build them byte-by-byte here. 7-Zip is used
 * only to VALIDATE the result (it can read RAR but not write it). This both proves
 * our byte-layout understanding and gives real fixtures for the parser / stored path.
 *
 * Run: node tests/make-fixtures.js <outDir>
 */
'use strict';
const fs = require('fs');
const path = require('path');

// ---- CRC-32 (same polynomial as worker.js) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(data, crc = 0) {
  let c = ~crc;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
  return ~c >>> 0;
}

function u8(...bytes) { return Buffer.from(bytes); }
function le16(v) { return Buffer.from([v & 255, (v >>> 8) & 255]); }
function le32(v) { return Buffer.from([v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]); }

// A RAR4 block = HEAD_CRC(2) + HEAD_TYPE(1) + HEAD_FLAGS(2) + HEAD_SIZE(2) + rest.
// HEAD_CRC is crc32 over [HEAD_TYPE .. end of header] & 0xFFFF. `headerBody` is
// everything from HEAD_TYPE onward (type, flags, size, and any fixed fields + name),
// NOT the trailing packed data. HEAD_SIZE must already be baked into headerBody.
function rar4Block(headerBody) {
  const crc = crc32(headerBody) & 0xFFFF;
  return Buffer.concat([le16(crc), headerBody]);
}

const MARK = u8(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00); // Rar!\x1a\x07\x00

function rar4Main() {
  const body = Buffer.concat([
    u8(0x73),      // HEAD_TYPE = MAIN_HEAD
    le16(0x0000),  // HEAD_FLAGS
    le16(13),      // HEAD_SIZE (7 base + 6 reserved)
    le16(0),       // RESERVED1 (HIGHPOSAV)
    le32(0),       // RESERVED2 (POSAV)
  ]);
  return rar4Block(body);
}

function rar4StoredFile(name, data) {
  const nameBuf = Buffer.from(name, 'latin1');
  const headSize = 32 + nameBuf.length; // 7 common + 25 fixed + name
  const body = Buffer.concat([
    u8(0x74),                 // HEAD_TYPE = FILE_HEAD
    le16(0x8000),             // HEAD_FLAGS: LONG_BLOCK (packed data follows)
    le16(headSize),           // HEAD_SIZE
    le32(data.length),        // PACK_SIZE
    le32(data.length),        // UNP_SIZE
    u8(0x02),                 // HOST_OS = Windows
    le32(crc32(data)),        // FILE_CRC (full 32-bit)
    le32(0x4F0A1234),         // FTIME (arbitrary MS-DOS datetime)
    u8(29),                   // UNP_VER (2.9)
    u8(0x30),                 // METHOD = stored
    le16(nameBuf.length),     // NAME_SIZE
    le32(0x20),               // ATTR (archive bit)
    nameBuf,                  // NAME
  ]);
  return Buffer.concat([rar4Block(body), Buffer.from(data)]);
}

function rar4End() {
  const body = Buffer.concat([
    u8(0x7b),      // HEAD_TYPE = ENDARC_HEAD
    le16(0x0000),  // HEAD_FLAGS
    le16(7),       // HEAD_SIZE
  ]);
  return rar4Block(body);
}

function buildRar4(files) {
  const parts = [MARK, rar4Main()];
  for (const f of files) parts.push(rar4StoredFile(f.name, f.data));
  parts.push(rar4End());
  return Buffer.concat(parts);
}

function main() {
  const outDir = process.argv[2] || path.join(__dirname, 'fixtures');
  fs.mkdirSync(outDir, { recursive: true });

  const files = [
    { name: 'hello.txt', data: Buffer.from('Hello, RAR world!\n') },
    { name: 'dir/nested.txt', data: Buffer.from('nested content, line two\n') },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ];
  const rar4 = buildRar4(files);
  const p = path.join(outDir, 'stored-rar4.rar');
  fs.writeFileSync(p, rar4);
  console.log('wrote', p, rar4.length, 'bytes');

  // Also dump expected contents as JSON for the test runner to check against.
  const expected = files.map((f) => ({ name: f.name, size: f.data.length, crc: (crc32(f.data) >>> 0) }));
  fs.writeFileSync(path.join(outDir, 'stored-rar4.expected.json'), JSON.stringify(expected, null, 2));
  console.log('expected:', JSON.stringify(expected));
}

main();
