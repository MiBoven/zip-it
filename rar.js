/* Zip-It — RAR reader (clean-room, no third-party libraries).
 *
 * Phased implementation. Currently supported:
 *   - RAR4 (1.5–4.x) block parsing + entry listing
 *   - RAR4 stored (method 0x30), unencrypted extraction with CRC32 verification
 *
 * Not yet: RAR4 compressed decoders (v15/v20/v29), RAR5, encryption, recovery.
 * Those throw a clear, catchable error so the app degrades gracefully.
 *
 * The module is self-contained (its own CRC-32 / readers) so it runs both inside
 * the worker (via importScripts) and under Node for tests, mirroring gpu-recover.js.
 *
 * API:
 *   Rar.sniff(head8)              -> 'rar4' | 'rar5' | null
 *   await Rar.open(read, size)    -> { format, version, entries:[...] }
 *   await Rar.extract(arc, entry, read, password) -> Uint8Array
 * where `read(offset, length)` returns a Promise<Uint8Array>.
 */
'use strict';

const Rar = (() => {
  // ---------- CRC-32 ----------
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

  function err(message, code) {
    const e = new Error(message);
    e.code = code || 'RAR';
    return e;
  }

  // ---------- little-endian readers over a Uint8Array ----------
  function r16(a, o) { return a[o] | (a[o + 1] << 8); }
  function r32(a, o) { return (a[o] | (a[o + 1] << 8) | (a[o + 2] << 16) | (a[o + 3] << 24)) >>> 0; }

  // RAR5 variable-length integer: little-endian base-128, high bit = continuation.
  // Values can exceed 32 bits (file sizes), so accumulate with multiplication.
  function readVint(a, o) {
    let val = 0, mul = 1, pos = o, byte;
    do {
      if (pos >= a.length) throw err('RAR5: truncated vint.');
      byte = a[pos++];
      val += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return { value: val, next: pos };
  }

  const RAR4_SIG = [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00];
  const RAR5_SIG = [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00];

  function matches(head, sig) {
    for (let i = 0; i < sig.length; i++) if (head[i] !== sig[i]) return false;
    return true;
  }

  // Returns 'rar4' | 'rar5' | null from the first 8 bytes.
  function sniff(head) {
    if (matches(head, RAR5_SIG)) return 'rar5';
    if (matches(head, RAR4_SIG)) return 'rar4';
    return null;
  }

  // ---------- RAR4 name decoding ----------
  // Names may be plain OEM/ASCII, or (flag 0x200) RAR's custom Unicode encoding:
  // an ASCII prefix, a 0 byte, then an encoded UTF-16 tail. We decode the common
  // cases; anything we cannot decode falls back to the ASCII prefix.
  function decodeNameRar4(bytes, unicode) {
    if (!unicode) {
      // OEM/ASCII — treat as UTF-8 (covers plain ASCII) with latin1 fallback.
      try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch (e) { return new TextDecoder('latin1').decode(bytes); }
    }
    let sep = bytes.indexOf(0);
    if (sep === -1) sep = bytes.length;
    const ascii = new TextDecoder('latin1').decode(bytes.subarray(0, sep));
    if (sep >= bytes.length - 1) return ascii; // no encoded tail
    // Decode the custom tail (see RAR EncodeFileName). highByte sets the upper byte.
    const enc = bytes.subarray(sep + 1);
    let encPos = 0;
    const highByte = enc[encPos++];
    let flagBits = 0, flags = 0;
    const out = [];
    let namePos = 0;
    while (encPos < enc.length) {
      if (flagBits === 0) { flags = enc[encPos++]; flagBits = 8; }
      flagBits -= 2;
      const type = (flags >> flagBits) & 3;
      if (type === 0) {
        out.push(enc[encPos++]);
      } else if (type === 1) {
        out.push(enc[encPos++] | (highByte << 8));
      } else if (type === 2) {
        const low = enc[encPos++];
        const high = enc[encPos++];
        out.push(low | (high << 8));
      } else { // type 3: run-length against the ASCII prefix
        let len = enc[encPos++];
        if (len & 0x80) {
          const corr = enc[encPos++];
          for (let i = 0; i < (len & 0x7f) + 2; i++) {
            const ch = (ascii.charCodeAt(namePos) || 0) + corr;
            out.push((ch & 0xff) | (highByte << 8));
            namePos++;
          }
        } else {
          for (let i = 0; i < len + 2; i++) { out.push(ascii.charCodeAt(namePos) || 0); namePos++; }
        }
        continue;
      }
      namePos++;
    }
    try { return String.fromCharCode(...out); } catch (e) { return ascii; }
  }

  // ---------- RAR4 block parsing ----------
  // Block common header (7 bytes): HEAD_CRC(2) HEAD_TYPE(1) HEAD_FLAGS(2) HEAD_SIZE(2).
  const T_MAIN = 0x73, T_FILE = 0x74, T_END = 0x7b, T_SUB = 0x7a, T_COMMENT = 0x75;

  async function openRar4(read, size, password) {
    const entries = [];
    let pos = 7; // after MARK_HEAD
    let guard = 0;
    while (pos + 7 <= size) {
      if (++guard > 100000) throw err('RAR4: too many blocks (corrupt?).');
      const base = await read(pos, 7);
      if (base.length < 7) break;
      const type = base[2];
      const flags = r16(base, 3);
      const headSize = r16(base, 5);
      if (headSize < 7) throw err('RAR4: invalid header size.');
      // MHD_PASSWORD (0x0080) on the main header = the whole block list is
      // encrypted (-hp). We cannot read file names without the password.
      if (type === T_MAIN && (flags & 0x0080)) throw err('This RAR4 archive has an encrypted file list (header encryption) — not supported yet.', 'RAR_HENC_TODO');
      // ADD_SIZE (packed data that follows the header) when LONG_BLOCK flag is set.
      let addSize = 0;
      if (flags & 0x8000) {
        const addBuf = await read(pos + 7, 4);
        addSize = r32(addBuf, 0);
      }
      if (type === T_END) break;
      if (type === T_FILE || type === T_SUB) {
        const hdr = await read(pos, headSize);
        const e = parseFileHeader(hdr, flags, pos, headSize);
        // Data starts right after the header; packed size is PACK_SIZE (+high).
        e.offset = pos + headSize;
        if (type === T_FILE) entries.push(e);
      }
      pos += headSize + addSize;
    }
    return { format: 'RAR', version: 4, entries };
  }

  // hdr: full header bytes (headSize long), starting at HEAD_CRC.
  function parseFileHeader(hdr, flags, blockPos, headSize) {
    // Offsets within hdr: common header is 7 bytes.
    let o = 7;
    let packLo = r32(hdr, o); o += 4;      // PACK_SIZE
    let unpLo = r32(hdr, o); o += 4;       // UNP_SIZE
    const hostOS = hdr[o]; o += 1;
    const fileCrc = r32(hdr, o); o += 4;
    o += 4;                                 // FTIME (MS-DOS)
    const unpVer = hdr[o]; o += 1;
    const method = hdr[o]; o += 1;
    const nameSize = r16(hdr, o); o += 2;
    const attr = r32(hdr, o); o += 4;
    // High 32 bits for >4GB files (flag 0x100).
    let packHi = 0, unpHi = 0;
    if (flags & 0x100) { packHi = r32(hdr, o); o += 4; unpHi = r32(hdr, o); o += 4; }
    const name = hdr.subarray(o, o + nameSize); o += nameSize;
    let salt = null;
    if (flags & 0x400) { salt = hdr.subarray(o, o + 8); o += 8; }
    // (EXT_TIME, flag 0x1000, trails here — ignored for now.)

    const csize = packHi * 4294967296 + packLo;
    const usize = unpHi * 4294967296 + unpLo;
    const isDir = (flags & 0xE0) === 0xE0; // directory marker: all dict bits set
    const path = decodeNameRar4(name, !!(flags & 0x200)).replace(/\\/g, '/');
    return {
      path, dir: isDir, size: usize, csize,
      method, unpVer, crc: fileCrc >>> 0, hostOS,
      encrypted: !!(flags & 0x04), salt, flags,
    };
  }

  // ---------- RAR5 block parsing ----------
  // Block layout: CRC32(4) | HeaderSize(vint) | [HeaderSize bytes:
  //   HeaderType(vint) HeaderFlags(vint) [ExtraSize(vint)] [DataSize(vint)]
  //   type-specific fields ... extra-area(ExtraSize bytes) ] | data-area(DataSize bytes)
  // HeaderSize counts from HeaderType up to and including the extra area.
  const R5_MAIN = 1, R5_FILE = 2, R5_SERVICE = 3, R5_ENCRYPTION = 4, R5_END = 5;

  async function openRar5(read, size, password) {
    const entries = [];
    let pos = 8; // after the 8-byte RAR5 signature
    let guard = 0;
    let crypt = null;            // { key } once header encryption is active (-hp)
    let headerEncrypted = false;
    while (pos < size) {
      if (++guard > 1000000) throw err('RAR5: too many blocks (corrupt?).');
      let body, headerSize, vlen, dataArea;
      if (crypt) {
        // Header-encrypted block: a 16-byte IV (plaintext) followed by the block
        // (CRC + size + body) as AES-256-CBC, padded up to a 16-byte boundary.
        // Decrypt one block first to learn the size, then decrypt the whole header.
        if (pos + 32 > size) break;
        const iv = await read(pos, 16);
        let cipher = await read(pos + 16, Math.min(16, size - (pos + 16)));
        if (cipher.length < 16) break;
        let plain = aesCbcDecrypt(cipher, crypt.key, iv);
        const hs = readVint(plain, 4);
        headerSize = hs.value; vlen = hs.next - 4;
        const rawHeaderSize = 4 + vlen + headerSize;
        const cipherLen = (rawHeaderSize + 15) & ~15;
        if (cipherLen > cipher.length) {
          cipher = await read(pos + 16, cipherLen);
          if (cipher.length < cipherLen) break;
          plain = aesCbcDecrypt(cipher, crypt.key, iv);
        }
        body = plain.subarray(4 + vlen, 4 + vlen + headerSize);
        dataArea = pos + 16 + cipherLen;   // data begins after the padded header
      } else {
        if (pos + 5 > size) break;
        const lead = await read(pos, 15);          // CRC(4) + up to 11 vint bytes
        if (lead.length < 5) break;
        const hs = readVint(lead, 4);
        headerSize = hs.value; vlen = hs.next - 4;
        const headerBodyStart = pos + 4 + vlen;
        body = await read(headerBodyStart, headerSize);
        dataArea = headerBodyStart + headerSize;
      }
      let o = 0;
      const ht = readVint(body, o); o = ht.next;
      const hf = readVint(body, o); o = hf.next;
      let extraSize = 0, dataSize = 0;
      if (hf.value & 0x0001) { const r = readVint(body, o); extraSize = r.value; o = r.next; }
      if (hf.value & 0x0002) { const r = readVint(body, o); dataSize = r.value; o = r.next; }
      const type = ht.value;
      if (type === R5_ENCRYPTION) {
        // Archive header-encryption record (-hp): same KDF as file encryption.
        const cv = readVint(body, o); o = cv.next;              // crypt version (0)
        const ef = readVint(body, o); o = ef.next; const cflags = ef.value;
        const lg2 = body[o]; o += 1;                            // log2(KDF rounds)
        const salt = body.subarray(o, o + 16); o += 16;
        let pswCheck = null;
        if (cflags & 0x0001) { pswCheck = body.subarray(o, o + 8); o += 8; }
        headerEncrypted = true;
        if (password == null || password === '') throw err('This archive is password-protected. Please enter the password.', 'NEED_PASSWORD');
        const d = rar5DeriveKeys(password, salt, lg2);
        if (pswCheck) { for (let i = 0; i < 8; i++) if (d.pswCheck[i] !== pswCheck[i]) throw err('Wrong password.', 'WRONG_PASSWORD'); }
        crypt = { key: d.key };
        const nextPos = dataArea + dataSize;
        if (nextPos <= pos) break;
        pos = nextPos;
        continue;
      }
      if (type === R5_END) break;
      if (type === R5_FILE || type === R5_SERVICE) {
        const e = parseRar5File(body, o, extraSize, headerSize);
        e.offset = dataArea;
        e.csize = dataSize;
        if (type === R5_FILE) entries.push(e);
      }
      const nextPos = dataArea + dataSize;
      if (nextPos <= pos) break; // no forward progress → stop
      pos = nextPos;
    }
    return { format: 'RAR', version: 5, entries, headerEncrypted };
  }

  function parseRar5File(body, o, extraSize, headerSize) {
    const ff = readVint(body, o); o = ff.next; const fileFlags = ff.value;
    const us = readVint(body, o); o = us.next; const unpSize = us.value;
    const at = readVint(body, o); o = at.next;                       // attributes
    if (fileFlags & 0x0002) { o += 4; }                              // inline mtime (unix)
    let crc = 0, hasCrc = false;
    if (fileFlags & 0x0004) { crc = r32(body, o); o += 4; hasCrc = true; }
    const ci = readVint(body, o); o = ci.next;
    const compInfo = ci.value;
    const version = compInfo & 0x3f;
    const solid = !!(compInfo & 0x40);
    const method = (compInfo >> 7) & 7;                              // 0 = store
    const ho = readVint(body, o); o = ho.next;                       // host OS
    const nl = readVint(body, o); o = nl.next;
    const name = body.subarray(o, o + nl.value); o += nl.value;
    let enc = null;
    if (extraSize > 0) enc = scanRar5Extra(body.subarray(headerSize - extraSize, headerSize));
    const path = new TextDecoder('utf-8').decode(name).replace(/\\/g, '/');
    return {
      path, dir: !!(fileFlags & 0x0001), size: unpSize,
      method, unpVer: 50 + version, crc: crc >>> 0, hasCrc, solid,
      encrypted: !!enc, salt: enc ? enc.salt : null, enc, rar5: true,
    };
  }

  // Scan a file header's extra area for the encryption record (type 1).
  function scanRar5Extra(ex) {
    let o = 0;
    while (o < ex.length) {
      const rs = readVint(ex, o); const recSize = rs.value; let p = rs.next;
      const recEnd = p + recSize;
      const rt = readVint(ex, p); p = rt.next;
      if (rt.value === 1) { // file encryption record
        const ver = readVint(ex, p); p = ver.next;
        const fl = readVint(ex, p); p = fl.next; const encFlags = fl.value;
        const kdfCount = ex[p]; p += 1;
        const salt = ex.subarray(p, p + 16); p += 16;
        const iv = ex.subarray(p, p + 16); p += 16;
        let check = null;
        if (encFlags & 0x0001) { check = ex.subarray(p, p + 12); p += 12; }
        return { version: ver.value, encFlags, kdfCount, salt, iv, check };
      }
      o = recEnd;
    }
    return null;
  }

  // ---------- public open ----------
  async function open(read, size, password) {
    const head = await read(0, 8);
    const kind = sniff(head);
    if (kind === 'rar5') return openRar5(read, size, password);
    if (kind !== 'rar4') throw err('Not a RAR archive.');
    return openRar4(read, size, password);
  }

  // =====================================================================
  // RAR 2.9 / 3.x decompressor (Unpack29): LZ + multi-table Huffman.
  // Clean-room from the documented algorithm. PPMd and VM filters are not
  // implemented yet and throw a clear, catchable error (rare for plain text).
  // Single-shot: decodes the whole entry into a window, no streaming, so it
  // assumes the unpacked size fits the 4 MB window (true for typical files).
  // =====================================================================
  const U29_LDECODE = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224];
  const U29_LBITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5];
  const U29_DDECODE = [0, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072, 196608, 262144, 327680, 393216, 458752, 524288, 589824, 655360, 720896, 786432, 851968, 917504, 983040, 1048576, 1310720, 1572864, 1835008, 2097152, 2359296, 2621440, 2883584, 3145728, 3407872, 3670016, 3932160];
  const U29_DBITS = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18];
  const U29_SDDECODE = [0, 4, 8, 16, 32, 64, 128, 192];
  const U29_SDBITS = [2, 2, 3, 4, 5, 6, 6, 6];
  const NC = 299, DC = 60, LDC = 17, RC = 28, BC = 20, HUFF = NC + DC + LDC + RC;
  const WINSIZE = 0x400000, WINMASK = WINSIZE - 1, LOW_DIST_REP = 16;

  function newDec() { return { DecodeLen: new Int32Array(16), DecodePos: new Int32Array(16), DecodeNum: null, MaxNum: 0 }; }

  function makeDecodeTables(lenTab, offset, dec, size) {
    const lenCount = new Int32Array(16);
    for (let i = 0; i < size; i++) lenCount[lenTab[offset + i] & 0x0f]++;
    lenCount[0] = 0;
    dec.DecodeNum = new Int32Array(size);
    dec.MaxNum = size;
    const tmpPos = new Int32Array(16);
    dec.DecodePos[0] = 0; dec.DecodeLen[0] = 0;
    // Left-aligned cumulative code limits: UpperLimit_i = 2*UpperLimit_{i-1} + count_i,
    // DecodeLen[i] = UpperLimit_i << (16-i). (Matches unrar's MakeDecodeTables.)
    let upperLimit = 0;
    for (let i = 1; i < 16; i++) {
      upperLimit += lenCount[i];
      dec.DecodeLen[i] = upperLimit * Math.pow(2, 16 - i);
      upperLimit *= 2;
      dec.DecodePos[i] = dec.DecodePos[i - 1] + lenCount[i - 1];
      tmpPos[i] = dec.DecodePos[i];
    }
    for (let i = 0; i < size; i++) { const l = lenTab[offset + i] & 0x0f; if (l) dec.DecodeNum[tmpPos[l]++] = i; }
  }

  function unpack29(packed, unpSize) {
    if (unpSize > WINSIZE) throw err('RAR: file too large for the current decompressor (> 4 MB).', 'RAR_PACK_TODO');
    const data = new Uint8Array(packed.length + 8);
    data.set(packed);
    let inAddr = 0, inBit = 0;
    function getbits() {
      const bf = (data[inAddr] << 16) | (data[inAddr + 1] << 8) | data[inAddr + 2];
      return (bf >>> (8 - inBit)) & 0xffff;
    }
    function addbits(n) { inBit += n; inAddr += inBit >> 3; inBit &= 7; }

    const LD = newDec(), DD = newDec(), LDD = newDec(), RD = newDec(), BD = newDec();
    const unpOldTable = new Uint8Array(HUFF);
    let tablesRead = false, prevLowDist = 0, lowDistRepCount = 0;

    function decodeNumber(dec) {
      const bf = getbits() & 0xfffe;
      let L = 1;
      while (L < 15 && bf >= dec.DecodeLen[L]) L++;
      addbits(L);
      let pos = dec.DecodePos[L] + (((bf - dec.DecodeLen[L - 1]) >>> (16 - L)));
      if (pos >= dec.MaxNum) pos = 0;
      return dec.DecodeNum[pos];
    }

    function readTables() {
      addbits((8 - inBit) & 7); // align to byte boundary
      const bf = getbits();
      if (bf & 0x8000) throw err('This RAR uses PPMd compression — not supported yet.', 'RAR_PPMD_TODO');
      prevLowDist = 0; lowDistRepCount = 0;
      if (!(bf & 0x4000)) unpOldTable.fill(0);
      addbits(2);
      const bitLength = new Uint8Array(BC);
      for (let i = 0; i < BC;) {
        const len = getbits() >> 12; addbits(4);
        if (len === 15) {
          let zc = getbits() >> 12; addbits(4);
          if (zc === 0) { bitLength[i++] = 15; }
          else { zc += 2; while (zc-- > 0 && i < BC) bitLength[i++] = 0; }
        } else bitLength[i++] = len;
      }
      makeDecodeTables(bitLength, 0, BD, BC);
      const table = new Uint8Array(HUFF);
      for (let i = 0; i < HUFF;) {
        const num = decodeNumber(BD);
        if (num < 16) { table[i] = (num + unpOldTable[i]) & 0x0f; i++; }
        else if (num < 18) {
          let n;
          if (num === 16) { n = (getbits() >> 13) + 3; addbits(3); } else { n = (getbits() >> 9) + 11; addbits(7); }
          if (i === 0) throw err('RAR: invalid compression table.');
          while (n-- > 0 && i < HUFF) { table[i] = table[i - 1]; i++; }
        } else {
          let n;
          if (num === 18) { n = (getbits() >> 13) + 3; addbits(3); } else { n = (getbits() >> 9) + 11; addbits(7); }
          while (n-- > 0 && i < HUFF) table[i++] = 0;
        }
      }
      tablesRead = true;
      makeDecodeTables(table, 0, LD, NC);
      makeDecodeTables(table, NC, DD, DC);
      makeDecodeTables(table, NC + DC, LDD, LDC);
      makeDecodeTables(table, NC + DC + LDC, RD, RC);
      unpOldTable.set(table);
    }

    function readEndOfBlock() {
      const bf = getbits();
      let newTable, newFile = false;
      if (bf & 0x8000) { newTable = true; addbits(1); }
      else { newFile = true; newTable = (bf & 0x4000) !== 0; addbits(2); }
      tablesRead = !newTable;
      if (newFile) return false;
      if (newTable) readTables();
      return true;
    }

    const win = new Uint8Array(WINSIZE);
    let unpPtr = 0, lastLength = 0;
    const oldDist = [0, 0, 0, 0];
    function insertOldDist(d) { oldDist[3] = oldDist[2]; oldDist[2] = oldDist[1]; oldDist[1] = oldDist[0]; oldDist[0] = d; }
    function copyString(len, dist) {
      let src = (unpPtr - dist) & WINMASK;
      while (len-- > 0) { win[unpPtr] = win[src]; src = (src + 1) & WINMASK; unpPtr = (unpPtr + 1) & WINMASK; }
    }

    readTables();
    let guard = 0;
    while (unpPtr < unpSize) {
      if (++guard > unpSize * 8 + 1000000) throw err('RAR: decompression made no progress (corrupt?).');
      const number = decodeNumber(LD);
      if (number < 256) { win[unpPtr] = number & 0xff; unpPtr = (unpPtr + 1) & WINMASK; continue; }
      if (number >= 271) {
        const li = number - 271;
        let length = U29_LDECODE[li] + 3;
        const lb = U29_LBITS[li];
        if (lb > 0) { length += getbits() >> (16 - lb); addbits(lb); }
        const dn = decodeNumber(DD);
        let distance = U29_DDECODE[dn] + 1;
        const db = U29_DBITS[dn];
        if (db > 0) {
          if (dn > 9) {
            if (db > 4) { distance += (getbits() >> (20 - db)) << 4; addbits(db - 4); }
            if (lowDistRepCount > 0) { lowDistRepCount--; distance += prevLowDist; }
            else {
              const low = decodeNumber(LDD);
              if (low === 16) { lowDistRepCount = LOW_DIST_REP - 1; distance += prevLowDist; }
              else { distance += low; prevLowDist = low; }
            }
          } else { distance += getbits() >> (16 - db); addbits(db); }
        }
        if (distance >= 0x2000) { length++; if (distance >= 0x40000) length++; }
        insertOldDist(distance); lastLength = length; copyString(length, distance); continue;
      }
      if (number === 256) { if (!readEndOfBlock()) break; continue; }
      if (number === 257) throw err('This RAR uses a VM filter — not supported yet.', 'RAR_FILTER_TODO');
      if (number === 258) { if (lastLength !== 0) copyString(lastLength, oldDist[0]); continue; }
      if (number < 263) {
        const dnum = number - 259;
        const distance = oldDist[dnum];
        for (let i = dnum; i > 0; i--) oldDist[i] = oldDist[i - 1];
        oldDist[0] = distance;
        const ln = decodeNumber(RD);
        let length = U29_LDECODE[ln] + 2;
        const lb = U29_LBITS[ln];
        if (lb > 0) { length += getbits() >> (16 - lb); addbits(lb); }
        lastLength = length; copyString(length, distance); continue;
      }
      const si = number - 263;
      let distance = U29_SDDECODE[si] + 1;
      const sb = U29_SDBITS[si];
      if (sb > 0) { distance += getbits() >> (16 - sb); addbits(sb); }
      insertOldDist(distance); lastLength = 2; copyString(2, distance);
    }
    return win.slice(0, unpSize);
  }

  // =====================================================================
  // RAR5 decompressor (Unpack5): LZ + Huffman with slot-coded lengths/distances.
  // Clean-room. Decodes into a buffer sized to the unpacked length (single file,
  // so match distances never exceed the current position — no window wrap needed).
  // VM filters (main slot 256) are not implemented yet and throw a clear error.
  // =====================================================================
  const NC5 = 306, DC5 = 64, LDC5 = 16, RC5 = 44, HUFF5 = NC5 + DC5 + LDC5 + RC5;

  function unpack50(packed, unpSize) {
    const data = new Uint8Array(packed.length + 8);
    data.set(packed);
    let inAddr = 0, inBit = 0;
    function getbits() { const bf = (data[inAddr] << 16) | (data[inAddr + 1] << 8) | data[inAddr + 2]; return (bf >>> (8 - inBit)) & 0xffff; }
    function getbits32() {
      let r = ((data[inAddr] << 24) | (data[inAddr + 1] << 16) | (data[inAddr + 2] << 8) | data[inAddr + 3]) >>> 0;
      r = (r << inBit) >>> 0;
      if (inBit > 0) r = (r | (data[inAddr + 4] >>> (8 - inBit))) >>> 0;
      return r >>> 0;
    }
    function addbits(n) { inBit += n; inAddr += inBit >> 3; inBit &= 7; }

    const LD = newDec(), DD = newDec(), LDD = newDec(), RD = newDec(), BD = newDec();
    let blockEndBit = 0, lastBlockInFile = false;

    function decodeNumber(dec) {
      const bf = getbits() & 0xfffe;
      let L = 1;
      while (L < 15 && bf >= dec.DecodeLen[L]) L++;
      addbits(L);
      let pos = dec.DecodePos[L] + (((bf - dec.DecodeLen[L - 1]) >>> (16 - L)));
      if (pos >= dec.MaxNum) pos = 0;
      return dec.DecodeNum[pos];
    }

    function readBlockHeader() {
      addbits((8 - inBit) & 7); // blocks are byte-aligned
      const flags = getbits() >> 8; addbits(8);
      const byteCount = ((flags >> 3) & 3) + 1;
      if (byteCount === 4) throw err('RAR5: bad block header size.', 'RAR5_HDR');
      const savedSum = getbits() >> 8; addbits(8);          // checksum precedes the size bytes
      let blockSize = 0, cs = 0x5a ^ flags;
      for (let i = 0; i < byteCount; i++) { const b = getbits() >> 8; addbits(8); cs ^= b; blockSize |= b << (i * 8); }
      if ((cs & 0xff) !== savedSum) throw err('RAR5: block header checksum mismatch.', 'RAR5_HDR');
      lastBlockInFile = (flags & 0x40) !== 0;
      const tablePresent = (flags & 0x80) !== 0;
      // inAddr now points at the block's data (header is byte-aligned); blockSize counts data bytes.
      blockEndBit = inAddr * 8 + (blockSize - 1) * 8 + ((flags & 7) + 1);
      return tablePresent;
    }

    function readTables() {
      const bitLength = new Uint8Array(20);
      for (let i = 0; i < 20;) {
        const len = getbits() >> 12; addbits(4);
        if (len === 15) {
          let zc = getbits() >> 12; addbits(4);
          if (zc === 0) bitLength[i++] = 15;
          else { zc += 2; while (zc-- > 0 && i < 20) bitLength[i++] = 0; }
        } else bitLength[i++] = len;
      }
      makeDecodeTables(bitLength, 0, BD, 20);
      const table = new Uint8Array(HUFF5);
      for (let i = 0; i < HUFF5;) {
        const num = decodeNumber(BD);
        if (num < 16) { table[i++] = num; }
        else if (num < 18) {
          let n;
          if (num === 16) { n = (getbits() >> 13) + 3; addbits(3); } else { n = (getbits() >> 9) + 11; addbits(7); }
          if (i === 0) throw err('RAR5: invalid table.');
          while (n-- > 0 && i < HUFF5) { table[i] = table[i - 1]; i++; }
        } else {
          let n;
          if (num === 18) { n = (getbits() >> 13) + 3; addbits(3); } else { n = (getbits() >> 9) + 11; addbits(7); }
          while (n-- > 0 && i < HUFF5) table[i++] = 0;
        }
      }
      makeDecodeTables(table, 0, LD, NC5);
      makeDecodeTables(table, NC5, DD, DC5);
      makeDecodeTables(table, NC5 + DC5, LDD, LDC5);
      makeDecodeTables(table, NC5 + DC5 + LDC5, RD, RC5);
    }

    function slotToLength(slot) {
      let length = 2, lbits;
      if (slot < 8) { lbits = 0; length += slot; }
      else { lbits = (slot >> 2) - 1; length += (4 | (slot & 3)) << lbits; }
      if (lbits > 0) { length += getbits() >> (16 - lbits); addbits(lbits); }
      return length;
    }

    const out = new Uint8Array(unpSize);
    let unpPtr = 0, lastLength = 0;
    const oldDist = [0, 0, 0, 0];
    function copyString(len, dist) {
      let src = unpPtr - dist;
      if (src < 0) throw err('RAR5: bad match distance.');
      while (len-- > 0 && unpPtr < unpSize) { out[unpPtr++] = out[src++]; }
    }

    // --- RAR5 filters (collected during decode, applied to the output afterwards) ---
    const filters = [];
    function readFilterData() {
      const byteCount = (getbits() >> 14) + 1; addbits(2);
      let v = 0; for (let i = 0; i < byteCount; i++) { v += (getbits() >> 8) << (i * 8); addbits(8); }
      return v >>> 0;
    }
    function readFilter() {
      const blockStart = readFilterData();
      const blockLength = readFilterData();
      const type = getbits() >> 13; addbits(3);
      let channels = 0;
      if (type === 0) { channels = (getbits() >> 11) + 1; addbits(5); } // delta
      filters.push({ start: (unpPtr + blockStart) >>> 0, length: blockLength, type, channels });
    }

    if (!readBlockHeader()) throw err('Solid RAR5 archives are not supported yet (this entry continues a previous one).', 'RAR_SOLID_TODO');
    readTables();
    let guard = 0, done = false;
    while (!done && unpPtr < unpSize) {
      if (++guard > unpSize * 8 + 2000000) throw err('RAR5: no progress (corrupt?).');
      while ((inAddr * 8 + inBit) >= blockEndBit) {
        if (lastBlockInFile) { done = true; break; }
        if (readBlockHeader()) readTables();
      }
      if (done) break;
      const slot = decodeNumber(LD);
      if (slot < 256) { out[unpPtr++] = slot; continue; }
      if (slot >= 262) {
        let length = slotToLength(slot - 262);
        const distSlot = decodeNumber(DD);
        let distance = 1, dbits;
        if (distSlot < 4) { dbits = 0; distance += distSlot; }
        else {
          dbits = (distSlot >> 1) - 1;
          distance += (2 | (distSlot & 1)) << dbits;
          if (dbits > 0) {
            if (dbits >= 4) {
              if (dbits > 4) { distance += (getbits32() >>> (36 - dbits)) << 4; addbits(dbits - 4); }
              distance += decodeNumber(LDD);
            } else { distance += getbits() >> (16 - dbits); addbits(dbits); }
          }
        }
        if (distance > 0x100) { length++; if (distance > 0x2000) { length++; if (distance > 0x40000) length++; } }
        oldDist[3] = oldDist[2]; oldDist[2] = oldDist[1]; oldDist[1] = oldDist[0]; oldDist[0] = distance;
        lastLength = length; copyString(length, distance); continue;
      }
      if (slot === 256) { readFilter(); continue; }
      if (slot === 257) { if (lastLength !== 0) copyString(lastLength, oldDist[0]); continue; }
      const dn = slot - 258;
      const distance = oldDist[dn];
      for (let i = dn; i > 0; i--) oldDist[i] = oldDist[i - 1];
      oldDist[0] = distance;
      const length = slotToLength(decodeNumber(RD));
      lastLength = length; copyString(length, distance);
    }
    applyRar5Filters(out, filters);
    return out;
  }

  // Apply RAR5 unpack filters to the decoded output, in order.
  // Types: 0 = delta, 1 = x86 E8, 2 = x86 E8/E9. ARM (3) and others are unsupported.
  function applyRar5Filters(out, filters) {
    for (const f of filters) {
      const start = f.start, len = f.length;
      if (start + len > out.length || len === 0) continue;
      if (f.type === 0) {
        const src = out.slice(start, start + len);
        let srcPos = 0;
        for (let ch = 0; ch < f.channels; ch++) {
          let prev = 0;
          for (let dest = ch; dest < len; dest += f.channels) { prev = (prev - src[srcPos++]) & 0xff; out[start + dest] = prev; }
        }
      } else if (f.type === 1 || f.type === 2) {
        const FILESIZE = 0x1000000, cmp2 = f.type === 2 ? 0xe9 : 0xe8;
        let i = 0;
        while (i < len - 4) {
          const b = out[start + i]; i++;
          if (b === 0xe8 || b === cmp2) {
            const off = (i + start) >>> 0;
            const p = start + i;
            const addr = (out[p] | (out[p + 1] << 8) | (out[p + 2] << 16) | (out[p + 3] << 24)) >>> 0;
            let v = null;
            if (addr & 0x80000000) { if (((addr + off) & 0x80000000) === 0) v = (addr + FILESIZE) >>> 0; }
            else { if (((addr - FILESIZE) & 0x80000000) !== 0) v = (addr - off) >>> 0; }
            if (v !== null) { out[p] = v & 0xff; out[p + 1] = (v >>> 8) & 0xff; out[p + 2] = (v >>> 16) & 0xff; out[p + 3] = (v >>> 24) & 0xff; }
            i += 4;
          }
        }
      } else {
        throw err('This RAR5 entry uses an unsupported filter (ARM/audio) — not supported yet.', 'RAR_FILTER_TODO');
      }
    }
  }

  // =====================================================================
  // RAR4 encryption: SHA-1 key derivation (UTF-16LE password + 8-byte salt,
  // 0x40000 rounds) and AES-128-CBC. Clean-room.
  // =====================================================================
  // --- incremental SHA-1 (big-endian, with copyable state for IV snapshots) ---
  function sha1Create() { return { h0: 0x67452301 | 0, h1: 0xEFCDAB89 | 0, h2: 0x98BADCFE | 0, h3: 0x10325476 | 0, h4: 0xC3D2E1F0 | 0, buf: new Uint8Array(64), bufLen: 0, total: 0 }; }
  const SHA1_W = new Int32Array(80);
  function sha1Block(s, p, off) {
    const w = SHA1_W;
    for (let i = 0; i < 16; i++) w[i] = (p[off + i * 4] << 24) | (p[off + i * 4 + 1] << 16) | (p[off + i * 4 + 2] << 8) | p[off + i * 4 + 3];
    for (let i = 16; i < 80; i++) { const v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (v << 1) | (v >>> 31); }
    let a = s.h0, b = s.h1, c = s.h2, d = s.h3, e = s.h4;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | ((~b) & d); k = 0x5A827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC | 0; }
      else { f = b ^ c ^ d; k = 0xCA62C1D6 | 0; }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    s.h0 = (s.h0 + a) | 0; s.h1 = (s.h1 + b) | 0; s.h2 = (s.h2 + c) | 0; s.h3 = (s.h3 + d) | 0; s.h4 = (s.h4 + e) | 0;
  }
  function sha1Update(s, data) {
    let i = 0; s.total += data.length;
    if (s.bufLen > 0) { while (s.bufLen < 64 && i < data.length) s.buf[s.bufLen++] = data[i++]; if (s.bufLen === 64) { sha1Block(s, s.buf, 0); s.bufLen = 0; } }
    for (; i + 64 <= data.length; i += 64) sha1Block(s, data, i);
    while (i < data.length) s.buf[s.bufLen++] = data[i++];
  }
  function sha1Copy(s) { const n = sha1Create(); n.h0 = s.h0; n.h1 = s.h1; n.h2 = s.h2; n.h3 = s.h3; n.h4 = s.h4; n.buf = s.buf.slice(); n.bufLen = s.bufLen; n.total = s.total; return n; }
  function sha1Final(s) {
    const total = s.total;
    const padLen = (s.bufLen < 56) ? (56 - s.bufLen) : (120 - s.bufLen);
    const tail = new Uint8Array(padLen + 8);
    tail[0] = 0x80;
    const hi = Math.floor(total / 0x20000000), lo = (total * 8) >>> 0;
    tail[padLen] = (hi >>> 24) & 0xff; tail[padLen + 1] = (hi >>> 16) & 0xff; tail[padLen + 2] = (hi >>> 8) & 0xff; tail[padLen + 3] = hi & 0xff;
    tail[padLen + 4] = (lo >>> 24) & 0xff; tail[padLen + 5] = (lo >>> 16) & 0xff; tail[padLen + 6] = (lo >>> 8) & 0xff; tail[padLen + 7] = lo & 0xff;
    sha1Update(s, tail);
    const out = new Uint8Array(20), hs = [s.h0, s.h1, s.h2, s.h3, s.h4];
    for (let i = 0; i < 5; i++) { out[i * 4] = (hs[i] >>> 24) & 0xff; out[i * 4 + 1] = (hs[i] >>> 16) & 0xff; out[i * 4 + 2] = (hs[i] >>> 8) & 0xff; out[i * 4 + 3] = hs[i] & 0xff; }
    return out;
  }

  // --- AES-128 (decrypt) ---
  const AES_SBOX = new Uint8Array([
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16]);
  const AES_INV = (() => { const t = new Uint8Array(256); for (let i = 0; i < 256; i++) t[AES_SBOX[i]] = i; return t; })();
  function gmul(a, b) { let p = 0; for (let i = 0; i < 8; i++) { if (b & 1) p ^= a; const hi = a & 0x80; a = (a << 1) & 0xff; if (hi) a ^= 0x1b; b >>= 1; } return p & 0xff; }
  const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36, 0x6c, 0xd8, 0xab, 0x4d];
  function aesExpandKey(key) {
    const nk = key.length / 4;           // 4 (AES-128) or 8 (AES-256)
    const nr = nk + 6;                    // 10 or 14 rounds
    const total = 16 * (nr + 1);
    const w = new Uint8Array(total); w.set(key);
    let rc = 0;
    for (let i = nk * 4; i < total; i += 4) {
      let t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
      if (i % (nk * 4) === 0) { const tmp = t0; t0 = AES_SBOX[t1] ^ AES_RCON[rc++]; t1 = AES_SBOX[t2]; t2 = AES_SBOX[t3]; t3 = AES_SBOX[tmp]; }
      else if (nk > 6 && (i % (nk * 4)) === 16) { t0 = AES_SBOX[t0]; t1 = AES_SBOX[t1]; t2 = AES_SBOX[t2]; t3 = AES_SBOX[t3]; }
      const b = i - nk * 4;
      w[i] = w[b] ^ t0; w[i + 1] = w[b + 1] ^ t1; w[i + 2] = w[b + 2] ^ t2; w[i + 3] = w[b + 3] ^ t3;
    }
    const rk = []; for (let r = 0; r <= nr; r++) rk.push(w.subarray(r * 16, r * 16 + 16));
    return { rk, nr };
  }
  function aesDecryptBlock(block, rk, nr, out) {
    const s = out; for (let i = 0; i < 16; i++) s[i] = block[i] ^ rk[nr][i];
    for (let round = nr - 1; round >= 0; round--) {
      // InvShiftRows
      let t = s[13]; s[13] = s[9]; s[9] = s[5]; s[5] = s[1]; s[1] = t;
      t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
      t = s[3]; s[3] = s[7]; s[7] = s[11]; s[11] = s[15]; s[15] = t;
      // InvSubBytes
      for (let i = 0; i < 16; i++) s[i] = AES_INV[s[i]];
      // AddRoundKey
      const k = rk[round]; for (let i = 0; i < 16; i++) s[i] ^= k[i];
      // InvMixColumns (skip on the final round)
      if (round > 0) {
        for (let c = 0; c < 16; c += 4) {
          const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
          s[c]     = gmul(a0, 14) ^ gmul(a1, 11) ^ gmul(a2, 13) ^ gmul(a3, 9);
          s[c + 1] = gmul(a0, 9) ^ gmul(a1, 14) ^ gmul(a2, 11) ^ gmul(a3, 13);
          s[c + 2] = gmul(a0, 13) ^ gmul(a1, 9) ^ gmul(a2, 14) ^ gmul(a3, 11);
          s[c + 3] = gmul(a0, 11) ^ gmul(a1, 13) ^ gmul(a2, 9) ^ gmul(a3, 14);
        }
      }
    }
  }
  function aesCbcDecrypt(data, key, iv) {
    const { rk, nr } = aesExpandKey(key);
    const n = data.length & ~15;
    const out = new Uint8Array(n), blk = new Uint8Array(16);
    let prev = iv;
    for (let off = 0; off < n; off += 16) {
      aesDecryptBlock(data.subarray(off, off + 16), rk, nr, blk);
      for (let i = 0; i < 16; i++) out[off + i] = blk[i] ^ prev[i];
      prev = data.subarray(off, off + 16);
    }
    return out;
  }

  // --- SHA-256 / HMAC-SHA256 / PBKDF2 (for RAR5 key derivation) ---
  const K256 = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  function sha256(msg) {
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const ml = msg.length;
    const withPad = (((ml + 8) >> 6) + 1) << 6;
    const b = new Uint8Array(withPad); b.set(msg); b[ml] = 0x80;
    const bitLo = (ml * 8) >>> 0, bitHi = Math.floor(ml / 0x20000000);
    b[withPad - 4] = (bitLo >>> 24) & 0xff; b[withPad - 3] = (bitLo >>> 16) & 0xff; b[withPad - 2] = (bitLo >>> 8) & 0xff; b[withPad - 1] = bitLo & 0xff;
    b[withPad - 8] = (bitHi >>> 24) & 0xff; b[withPad - 7] = (bitHi >>> 16) & 0xff; b[withPad - 6] = (bitHi >>> 8) & 0xff; b[withPad - 5] = bitHi & 0xff;
    const w = new Uint32Array(64);
    for (let off = 0; off < withPad; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = (b[off + i * 4] << 24) | (b[off + i * 4 + 1] << 16) | (b[off + i * 4 + 2] << 8) | b[off + i * 4 + 3];
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15], y = w[i - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = h0, bb = h1, c = h2, d = h3, e = h4, f = h5, g = h6, hh = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ ((~e) & g);
        const t1 = (hh + S1 + ch + K256[i] + w[i]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & bb) ^ (a & c) ^ (bb & c);
        const t2 = (S0 + maj) | 0;
        hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + bb) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + hh) | 0;
    }
    const out = new Uint8Array(32), hs = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 8; i++) { out[i * 4] = (hs[i] >>> 24) & 0xff; out[i * 4 + 1] = (hs[i] >>> 16) & 0xff; out[i * 4 + 2] = (hs[i] >>> 8) & 0xff; out[i * 4 + 3] = hs[i] & 0xff; }
    return out;
  }
  function hmacSha256(key, msg) {
    let k = key;
    if (k.length > 64) k = sha256(k);
    const pad = new Uint8Array(64); pad.set(k);
    const ip = new Uint8Array(64 + msg.length), op = new Uint8Array(96);
    for (let i = 0; i < 64; i++) { ip[i] = pad[i] ^ 0x36; op[i] = pad[i] ^ 0x5c; }
    ip.set(msg, 64);
    op.set(sha256(ip), 64);
    return sha256(op);
  }
  function pbkdf2Sha256(pwd, salt, iters) {
    const blk = new Uint8Array(salt.length + 4); blk.set(salt); blk[salt.length + 3] = 1;
    let u = hmacSha256(pwd, blk);
    const f = u.slice();
    for (let i = 1; i < iters; i++) { u = hmacSha256(pwd, u); for (let k = 0; k < 32; k++) f[k] ^= u[k]; }
    return f;
  }
  const te5 = new TextEncoder();
  // RAR5 derives three values from one HMAC-SHA256 chain over (salt||0x00000001):
  // the AES-256 key at 2^kdfCount iterations and a password-check value 32 iterations
  // later, both as the running XOR of all U_i so far. The check is folded 32→8 bytes
  // and matched against the stored field — a content-independent password test.
  function rar5DeriveKeys(passwordStr, salt, kdfCount) {
    const pwd = te5.encode(passwordStr);
    const count = 1 << kdfCount;
    const blk = new Uint8Array(salt.length + 4); blk.set(salt); blk[salt.length + 3] = 1;
    let u = hmacSha256(pwd, blk);
    const F = u.slice();
    let key = count === 1 ? F.slice() : null, checkVal = null;
    for (let n = 2; n <= count + 32; n++) {
      u = hmacSha256(pwd, u);
      for (let k = 0; k < 32; k++) F[k] ^= u[k];
      if (n === count) key = F.slice();
      if (n === count + 32) checkVal = F.slice();
    }
    const pswCheck = new Uint8Array(8);
    for (let i = 0; i < 32; i++) pswCheck[i % 8] ^= checkVal[i];
    return { key, pswCheck };
  }

  // RAR4 key derivation: password as UTF-16LE + 8-byte salt (if present),
  // hashed with SHA-1 over 0x40000 rounds; 16 IV bytes snapshotted along the way;
  // the AES key is the final digest with each 32-bit word byte-reversed.
  function rar4DeriveKeyIV(passwordStr, salt) {
    const pwLen = passwordStr.length;
    const saltLen = salt ? 8 : 0;
    const rawLen = pwLen * 2 + saltLen;
    const raw = new Uint8Array(rawLen + 3);
    for (let i = 0; i < pwLen; i++) { const c = passwordStr.charCodeAt(i); raw[i * 2] = c & 0xff; raw[i * 2 + 1] = (c >> 8) & 0xff; }
    if (salt) raw.set(salt.subarray(0, 8), pwLen * 2);
    const sha = sha1Create();
    const iv = new Uint8Array(16);
    const ROUNDS = 0x40000;
    for (let i = 0; i < ROUNDS; i++) {
      raw[rawLen] = i & 0xff; raw[rawLen + 1] = (i >> 8) & 0xff; raw[rawLen + 2] = (i >> 16) & 0xff;
      sha1Update(sha, raw);
      if ((i & 0x3fff) === 0) { const d = sha1Final(sha1Copy(sha)); iv[i >> 14] = d[19]; }
    }
    const d = sha1Final(sha);
    const key = new Uint8Array(16);
    for (let w = 0; w < 4; w++) for (let b = 0; b < 4; b++) key[w * 4 + b] = d[w * 4 + (3 - b)];
    return { key, iv };
  }

  // ---------- extraction ----------
  async function extract(arc, e, read, password) {
    if (e.dir) return new Uint8Array(0);
    if (!e.rar5 && (e.flags & 0x03)) throw err('This file is split across multiple RAR volumes — not supported yet.', 'RAR_SPLIT_TODO');
    let data = await read(e.offset, e.csize);
    let verified = false; // RAR5 password confirmed via the check field (its CRC is then "tweaked" and not directly comparable)
    if (e.encrypted) {
      if (password == null || password === '') throw err('This archive is password-protected. Please enter the password.', 'NEED_PASSWORD');
      if (e.rar5) {
        if (!e.enc || !e.enc.iv) throw err('RAR5 header encryption is not supported yet.', 'RAR_ENC_TODO');
        const { key, pswCheck } = rar5DeriveKeys(password, e.enc.salt, e.enc.kdfCount);
        if (e.enc.check) { for (let i = 0; i < 8; i++) if (pswCheck[i] !== e.enc.check[i]) throw err('Wrong password.', 'WRONG_PASSWORD'); verified = true; }
        data = aesCbcDecrypt(data, key, e.enc.iv);
      } else {
        const { key, iv } = rar4DeriveKeyIV(password, e.salt);
        data = aesCbcDecrypt(data, key, iv);
      }
    }
    try {
      const stored = e.rar5 ? e.method === 0 : e.method === 0x30;
      if (stored) {
        const out = (data.length === e.size ? data : data.subarray(0, e.size)).slice();
        if (out.length !== e.size) throw err('RAR: stored size mismatch.');
        if ((!e.rar5 || e.hasCrc) && !verified && crc32(out) !== e.crc) throw err('RAR: CRC mismatch (damaged data).', 'CRC');
        return out;
      }
      if (e.rar5) {
        const out = unpack50(data, e.size);
        if (out.length !== e.size) throw err('RAR5: wrong decompressed size.');
        if (e.hasCrc && !verified && crc32(out) !== e.crc) throw err('RAR5: CRC mismatch after decompression.', 'CRC');
        return out;
      }
      if (e.unpVer >= 29) {
        const out = unpack29(data, e.size);
        if (crc32(out) !== e.crc) throw err('RAR: CRC mismatch after decompression.', 'CRC');
        return out;
      }
      throw err('Older RAR compression (v' + e.unpVer + ') is not supported yet.', 'RAR_PACK_TODO');
    } catch (ex) {
      if (e.encrypted && !/TODO/.test(ex.code || '')) throw err('Wrong password or damaged data.', 'WRONG_PASSWORD');
      throw ex;
    }
  }

  // Build a fast password verifier bound to one small encrypted RAR4 entry.
  // Reads the encrypted bytes once; the returned sync function tests a password
  // string by deriving the key, decrypting and decoding, then checking the CRC.
  // (The 0x40000-round KDF dominates the cost — see rar4DeriveKeyIV / GPU later.)
  async function makeVerifier(e, read) {
    if (!e.encrypted) throw err('Entry is not encrypted.');
    if (e.rar5) {
      if (!e.enc || !e.enc.check) throw err('This RAR5 archive has no password-check field to recover against yet.', 'RAR5_TODO');
      const salt = e.enc.salt, kdfCount = e.enc.kdfCount, check = e.enc.check;
      return function verify(pwStr) {
        try { const { pswCheck } = rar5DeriveKeys(pwStr, salt, kdfCount); for (let i = 0; i < 8; i++) if (pswCheck[i] !== check[i]) return false; return true; }
        catch (_) { return false; }
      };
    }
    if (e.flags & 0x03) throw err('Split entry cannot be used for recovery.', 'RAR_SPLIT_TODO');
    const stored = e.method === 0x30;
    if (!stored && e.unpVer < 29) throw err('This RAR compression cannot be verified yet.', 'RAR_PACK_TODO');
    if (!e.size) throw err('Entry is empty — cannot verify a password against it.', 'RAR_EMPTY');
    const data = await read(e.offset, e.csize);
    return function verify(pwStr) {
      try {
        const { key, iv } = rar4DeriveKeyIV(pwStr, e.salt);
        const dec = aesCbcDecrypt(data, key, iv);
        const out = stored ? dec.subarray(0, e.size) : unpack29(dec, e.size);
        return out.length === e.size && crc32(out) === e.crc;
      } catch (_) { return false; }
    };
  }

  // Read the RAR5 archive header-encryption record (-hp) without a password.
  // Returns { salt, kdfCount, check } for building a password verifier, or null
  // when the archive is not header-encrypted.
  async function headerCryptInfo(read, size) {
    const head = await read(0, 8);
    if (sniff(head) !== 'rar5') return null;
    const lead = await read(8, 15);
    if (lead.length < 5) return null;
    const hs = readVint(lead, 4); const headerSize = hs.value; const vlen = hs.next - 4;
    const body = await read(8 + 4 + vlen, headerSize);
    let o = 0;
    const ht = readVint(body, o); o = ht.next;
    const hf = readVint(body, o); o = hf.next;
    if (ht.value !== R5_ENCRYPTION) return null;
    if (hf.value & 0x0001) { const r = readVint(body, o); o = r.next; }
    if (hf.value & 0x0002) { const r = readVint(body, o); o = r.next; }
    const cv = readVint(body, o); o = cv.next;              // crypt version
    const ef = readVint(body, o); o = ef.next; const cflags = ef.value;
    const lg2 = body[o]; o += 1;
    const salt = body.subarray(o, o + 16); o += 16;
    let check = null;
    if (cflags & 0x0001) { check = body.subarray(o, o + 8); o += 8; }
    return { salt, kdfCount: lg2, check };
  }

  // A password verifier for a header-encrypted RAR5, from headerCryptInfo().
  // Content-independent and fast (PBKDF2 only), like the RAR5 file verifier.
  function headerVerifier(info) {
    if (!info || !info.check) throw err('This archive has no password-check field to recover against.', 'RAR5_TODO');
    const { salt, kdfCount, check } = info;
    return function verify(pwStr) {
      try { const { pswCheck } = rar5DeriveKeys(pwStr, salt, kdfCount); for (let i = 0; i < 8; i++) if (pswCheck[i] !== check[i]) return false; return true; }
      catch (_) { return false; }
    };
  }

  return { sniff, open, extract, makeVerifier, headerCryptInfo, headerVerifier, rar4DeriveKeyIV, crc32, _decodeNameRar4: decodeNameRar4 };
})();

if (typeof self !== 'undefined') self.Rar = Rar;
if (typeof module !== 'undefined' && module.exports) module.exports = Rar;
