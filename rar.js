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

  // ---------- extraction ----------
  async function extract(arc, e, read, password) {
    if (e.dir) return new Uint8Array(0);
    if (e.encrypted) throw err('This RAR entry is password-protected — encryption is not supported yet.', 'RAR_ENC_TODO');
    const stored = e.rar5 ? e.method === 0 : e.method === 0x30;
    const data = await read(e.offset, e.csize);
    if (stored) {
      const out = data.length === e.csize ? data : data.subarray(0, e.csize);
      if (out.length !== e.size) throw err('RAR: stored size mismatch.');
      if ((!e.rar5 || e.hasCrc) && crc32(out) !== e.crc) throw err('RAR: CRC mismatch (damaged data).', 'CRC');
      return out;
    }
    throw err('This RAR entry is compressed — the decompressor is not implemented yet.', 'RAR_PACK_TODO');
  }

  return { sniff, open, extract, crc32, _decodeNameRar4: decodeNameRar4 };
})();

if (typeof self !== 'undefined') self.Rar = Rar;
if (typeof module !== 'undefined' && module.exports) module.exports = Rar;
