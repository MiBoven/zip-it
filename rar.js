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

  async function openRar4(read, size) {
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

  async function openRar5(read, size) {
    const entries = [];
    let pos = 8; // after the 8-byte RAR5 signature
    let guard = 0;
    while (pos + 5 <= size) {
      if (++guard > 1000000) throw err('RAR5: too many blocks (corrupt?).');
      const lead = await read(pos, 15);          // CRC(4) + up to 11 vint bytes
      if (lead.length < 5) break;
      const hs = readVint(lead, 4);
      const headerSize = hs.value;
      const vlen = hs.next - 4;
      const bodyStart = pos + 4 + vlen;
      const body = await read(bodyStart, headerSize);
      let o = 0;
      const ht = readVint(body, o); o = ht.next;
      const hf = readVint(body, o); o = hf.next;
      let extraSize = 0, dataSize = 0;
      if (hf.value & 0x0001) { const r = readVint(body, o); extraSize = r.value; o = r.next; }
      if (hf.value & 0x0002) { const r = readVint(body, o); dataSize = r.value; o = r.next; }
      const type = ht.value;
      const dataStart = bodyStart + headerSize;
      if (type === R5_END) break;
      if (type === R5_FILE || type === R5_SERVICE) {
        const e = parseRar5File(body, o, extraSize, headerSize);
        e.offset = dataStart;
        e.csize = dataSize;
        if (type === R5_FILE) entries.push(e);
      }
      const nextPos = dataStart + dataSize;
      if (nextPos <= pos) break; // no forward progress → stop
      pos = nextPos;
    }
    return { format: 'RAR', version: 5, entries };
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
    const method = (compInfo >> 7) & 7;                              // 0 = store
    const ho = readVint(body, o); o = ho.next;                       // host OS
    const nl = readVint(body, o); o = nl.next;
    const name = body.subarray(o, o + nl.value); o += nl.value;
    let enc = null;
    if (extraSize > 0) enc = scanRar5Extra(body.subarray(headerSize - extraSize, headerSize));
    const path = new TextDecoder('utf-8').decode(name).replace(/\\/g, '/');
    return {
      path, dir: !!(fileFlags & 0x0001), size: unpSize,
      method, unpVer: 50 + version, crc: crc >>> 0, hasCrc,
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
  async function open(read, size) {
    const head = await read(0, 8);
    const kind = sniff(head);
    if (kind === 'rar5') return openRar5(read, size);
    if (kind !== 'rar4') throw err('Not a RAR archive.');
    return openRar4(read, size);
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

  // ---------- extraction ----------
  async function extract(arc, e, read, password) {
    if (e.dir) return new Uint8Array(0);
    if (!e.rar5 && (e.flags & 0x03)) throw err('This file is split across multiple RAR volumes — not supported yet.', 'RAR_SPLIT_TODO');
    if (e.encrypted) throw err('This RAR entry is password-protected — encryption is not supported yet.', 'RAR_ENC_TODO');
    const stored = e.rar5 ? e.method === 0 : e.method === 0x30;
    const data = await read(e.offset, e.csize);
    if (stored) {
      const out = data.length === e.csize ? data : data.subarray(0, e.csize);
      if (out.length !== e.size) throw err('RAR: stored size mismatch.');
      if ((!e.rar5 || e.hasCrc) && crc32(out) !== e.crc) throw err('RAR: CRC mismatch (damaged data).', 'CRC');
      return out;
    }
    if (e.rar5) throw err('RAR5 compressed entries are not supported yet.', 'RAR_PACK_TODO');
    if (e.unpVer >= 29) {
      const out = unpack29(data.subarray(0, e.csize), e.size);
      if (crc32(out) !== e.crc) throw err('RAR: CRC mismatch after decompression.', 'CRC');
      return out;
    }
    throw err('Older RAR compression (v' + e.unpVer + ') is not supported yet.', 'RAR_PACK_TODO');
  }

  return { sniff, open, extract, crc32, _decodeNameRar4: decodeNameRar4 };
})();

if (typeof self !== 'undefined') self.Rar = Rar;
if (typeof module !== 'undefined' && module.exports) module.exports = Rar;
