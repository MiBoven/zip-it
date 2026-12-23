/* Zip-It RAR tests. Run: node tests/run.js
 * Generates fixtures if missing, then checks rar.js listing + extraction,
 * and cross-checks the listing against 7-Zip when available.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const Rar = require('../rar.js');

const FIX = path.join(require('os').tmpdir(), 'ziprar-fixtures');
let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('  FAIL:', msg); } }

function makeRead(buf) {
  return async (off, len) => Uint8Array.prototype.slice.call(new Uint8Array(buf.buffer, buf.byteOffset, buf.length), off, off + len);
}

function sevenZip() {
  for (const p of ['C:/Program Files/7-Zip/7z.exe', '7z', '7za', '7zz']) {
    try { execFileSync(p, ['i'], { stdio: 'ignore' }); return p; } catch (e) { /* try next */ }
  }
  return null;
}

async function testStoredRar4() {
  console.log('RAR4 stored: listing + extraction');
  const file = path.join(FIX, 'stored-rar4.rar');
  const expected = JSON.parse(fs.readFileSync(path.join(FIX, 'stored-rar4.expected.json'), 'utf8'));
  const buf = fs.readFileSync(file);
  const read = makeRead(buf);

  // sniff
  const head = buf.subarray(0, 8);
  ok(Rar.sniff(head) === 'rar4', 'sniff → rar4');

  const arc = await Rar.open(read, buf.length);
  ok(arc.version === 4, 'version 4');
  ok(arc.entries.length === expected.length, `entry count ${arc.entries.length} == ${expected.length}`);

  for (let i = 0; i < expected.length; i++) {
    const e = arc.entries[i], x = expected[i];
    ok(e.path === x.name, `name[${i}] ${e.path} == ${x.name}`);
    ok(e.size === x.size, `size[${i}] ${e.size} == ${x.size}`);
    ok(e.crc === (x.crc >>> 0), `crc[${i}] ${e.crc} == ${x.crc >>> 0}`);
    ok(e.method === 0x30, `method[${i}] stored`);
    ok(!e.encrypted, `not encrypted[${i}]`);
    const data = await Rar.extract(arc, e, read);
    ok(data.length === x.size, `extract size[${i}] ${data.length} == ${x.size}`);
    ok(Rar.crc32(data) === (x.crc >>> 0), `extract crc[${i}]`);
  }

  // Cross-check against 7-Zip listing (names only).
  const sz = sevenZip();
  if (sz) {
    const out = execFileSync(sz, ['l', '-ba', file], { encoding: 'utf8' });
    const names7z = out.trim().split(/\r?\n/).map((l) => l.trim().split(/\s+/).slice(5).join(' ')).filter(Boolean).sort();
    const namesOurs = arc.entries.map((e) => e.path).sort();
    ok(JSON.stringify(names7z) === JSON.stringify(namesOurs), `7z names match: 7z=${JSON.stringify(names7z)} ours=${JSON.stringify(namesOurs)}`);
  } else {
    console.log('  (7-Zip not found — skipped cross-check)');
  }
}

// Parse `7z l -slt` into per-file records (those having a Size field).
function sevenZipList(sz, file) {
  const out = execFileSync(sz, ['l', '-slt', file], { encoding: 'utf8' });
  const blocks = out.split(/\r?\n\r?\n/);
  const recs = [];
  for (const b of blocks) {
    const rec = {};
    for (const line of b.split(/\r?\n/)) {
      const m = line.match(/^(.+?) = (.*)$/);
      if (m) rec[m[1].trim()] = m[2].trim();
    }
    if ('Size' in rec && 'Path' in rec) recs.push(rec);
  }
  return recs;
}

async function testRar5Examples() {
  const dir = path.join(__dirname, '..', 'examples');
  if (!fs.existsSync(dir)) { console.log('RAR5 examples: (examples/ missing — skipped)'); return; }
  const sz = sevenZip();
  const files = fs.readdirSync(dir).filter((f) => /\.rar$/i.test(f));
  for (const f of files) {
    console.log(`RAR5 example: ${f} (parser vs 7-Zip)`);
    const buf = fs.readFileSync(path.join(dir, f));
    if (Rar.sniff(buf.subarray(0, 8)) !== 'rar5') { console.log('  (not RAR5 — skipped)'); continue; }
    const arc = await Rar.open(makeRead(buf), buf.length);
    ok(arc.version === 5, `${f}: version 5`);
    ok(arc.entries.length > 0, `${f}: has entries`);
    if (!sz) { console.log('  (7-Zip not found — structural check only)'); continue; }
    const recs = sevenZipList(sz, path.join(dir, f));
    const byName = {};
    for (const r of recs) byName[r.Path.replace(/\\/g, '/')] = r;
    ok(arc.entries.length === recs.length, `${f}: count ${arc.entries.length} == ${recs.length}`);
    for (const e of arc.entries) {
      const r = byName[e.path];
      ok(!!r, `${f}: 7z knows ${e.path}`);
      if (!r) continue;
      ok(e.size === Number(r.Size), `${f}:${e.path} size ${e.size} == ${r.Size}`);
      ok(e.encrypted === (r.Encrypted === '+'), `${f}:${e.path} encrypted ${e.encrypted} == ${r.Encrypted}`);
    }
  }
}

// Optional: decompress real RAR4/v29 archives if the locally downloaded
// fixtures are present (examples/_dl, gitignored). Validates against the stored
// FILE_CRC. Filter/PPMd entries are allowed to be skipped (not yet implemented).
async function testUnpack29Local() {
  const dir = path.join(__dirname, '..', 'examples', '_dl');
  if (!fs.existsSync(dir)) { console.log('Unpack29: (examples/_dl missing — skipped)'); return; }
  const files = fs.readdirSync(dir).filter((f) => /\.rar$/i.test(f));
  let compressedPasses = 0;
  for (const f of files) {
    const buf = fs.readFileSync(path.join(dir, f));
    if (Rar.sniff(buf.subarray(0, 8)) !== 'rar4') continue;
    let arc;
    try { arc = await Rar.open(makeRead(buf), buf.length); } catch (e) { continue; }
    for (const e of arc.entries) {
      if (e.dir) continue;
      let out;
      try { out = await Rar.extract(arc, e, makeRead(buf)); }
      catch (err) {
        // Only genuine not-yet-implemented features (or needing a password) may be skipped.
        ok(/TODO/.test(err.code || '') || err.code === 'NEED_PASSWORD', `${f}:${e.path} unexpected error: ${err.message}`);
        continue;
      }
      ok(out.length === e.size, `${f}:${e.path} size`);
      ok(Rar.crc32(out) === e.crc, `${f}:${e.path} crc`);
      if (e.method !== 0x30 && Rar.crc32(out) === e.crc) compressedPasses++;
    }
  }
  console.log(`Unpack29: ${compressedPasses} compressed entries decoded & CRC-verified`);
  ok(compressedPasses > 0, 'at least one v29-compressed entry decoded (need fixtures in examples/_dl)');
}

// Optional: RAR4 encryption. jr-rar4-content-enc.rar (junrar) holds a 10-byte
// file encrypted with password "test"; a wrong password must be rejected.
// Optional: RAR5 decompression (v50). Uses jr-rar5-m3-128k.rar (307 KB, multi-block)
// and any other local rar5 fixtures; filter/PPMd/encrypted entries may be skipped.
async function testUnpack50Local() {
  const dir = path.join(__dirname, '..', 'examples', '_dl');
  if (!fs.existsSync(dir)) { console.log('Unpack50: (examples/_dl missing — skipped)'); return; }
  let compressedPasses = 0;
  for (const f of fs.readdirSync(dir).filter((x) => /\.rar$/i.test(x))) {
    const buf = fs.readFileSync(path.join(dir, f));
    if (Rar.sniff(buf.subarray(0, 8)) !== 'rar5') continue;
    let arc;
    try { arc = await Rar.open(makeRead(buf), buf.length); } catch (e) { continue; }
    for (const e of arc.entries) {
      if (e.dir || e.method === 0) continue;
      let out;
      try { out = await Rar.extract(arc, e, makeRead(buf)); }
      catch (err) { ok(/TODO/.test(err.code || '') || err.code === 'NEED_PASSWORD', `${f}:${e.path} unexpected: ${err.message}`); continue; }
      ok(!e.hasCrc || Rar.crc32(out) === e.crc, `${f}:${e.path} rar5 crc`);
      if (e.hasCrc && Rar.crc32(out) === e.crc) compressedPasses++;
    }
  }
  console.log(`Unpack50: ${compressedPasses} compressed RAR5 entries decoded & CRC-verified`);
  ok(compressedPasses > 0, 'at least one v50-compressed entry decoded (need rar5 fixtures in examples/_dl)');
}

async function testRar4Crypt() {
  const p = path.join(__dirname, '..', 'examples', '_dl', 'jr-rar4-content-enc.rar');
  if (!fs.existsSync(p)) { console.log('RAR4 crypto: (fixture missing — skipped)'); return; }
  console.log('RAR4 crypto: decrypt with password');
  const buf = fs.readFileSync(p);
  const arc = await Rar.open(makeRead(buf), buf.length);
  const e = arc.entries[0];
  ok(e.encrypted, 'entry is encrypted');
  const right = await Rar.extract(arc, e, makeRead(buf), 'test');
  ok(right.length === e.size && Rar.crc32(right) === e.crc, 'correct password decrypts + CRC matches');
  let rejected = false;
  try { await Rar.extract(arc, e, makeRead(buf), 'nope'); } catch (err) { rejected = true; } // any error = not extracted
  ok(rejected, 'wrong password does not extract');
  // verifier used by recovery
  const verify = await Rar.makeVerifier(e, makeRead(buf));
  ok(verify('test') === true, 'verifier accepts correct password');
  ok(verify('nope') === false, 'verifier rejects wrong password');
}

// Optional: RAR5 encryption (AES-256 + PBKDF2-SHA256). rf-rar5-psw.rar (rarfile)
// is encrypted with password "password"; content is "000\n001\n...".
async function testRar5Crypt() {
  const p = path.join(__dirname, '..', 'examples', '_dl', 'rf-rar5-psw.rar');
  if (!fs.existsSync(p)) { console.log('RAR5 crypto: (fixture missing — skipped)'); return; }
  console.log('RAR5 crypto: decrypt + verify');
  const buf = fs.readFileSync(p);
  const arc = await Rar.open(makeRead(buf), buf.length);
  for (const e of arc.entries) {
    if (e.dir) continue;
    const out = await Rar.extract(arc, e, makeRead(buf), 'password');
    ok(out.length === e.size && String.fromCharCode(...out.subarray(0, 8)) === '000\n001\n', `${e.path} decrypts to expected plaintext`);
  }
  let rejected = false;
  try { await Rar.extract(arc, arc.entries[0], makeRead(buf), 'nope'); } catch (err) { rejected = err.code === 'WRONG_PASSWORD'; }
  ok(rejected, 'wrong RAR5 password rejected');
  const verify = await Rar.makeVerifier(arc.entries[0], makeRead(buf));
  ok(verify('password') === true && verify('nope') === false, 'RAR5 verifier (password-check field)');
}

// Optional: RAR5 header encryption (-hp). rf-rar5-hpsw.rar (rarfile) hides its
// whole file list behind password "password"; stest1 is compressed, stest2 stored.
async function testRar5HeaderCrypt() {
  const p = path.join(__dirname, '..', 'examples', '_dl', 'rf-rar5-hpsw.rar');
  if (!fs.existsSync(p)) { console.log('RAR5 header crypto: (fixture missing — skipped)'); return; }
  console.log('RAR5 header crypto: unlock + list + extract');
  const buf = fs.readFileSync(p);
  let needPw = false, wrongPw = false;
  try { await Rar.open(makeRead(buf), buf.length); } catch (e) { needPw = e.code === 'NEED_PASSWORD'; }
  try { await Rar.open(makeRead(buf), buf.length, 'nope'); } catch (e) { wrongPw = e.code === 'WRONG_PASSWORD'; }
  ok(needPw, 'listing without a password is refused (NEED_PASSWORD)');
  ok(wrongPw, 'listing with a wrong password is refused (WRONG_PASSWORD)');
  const arc = await Rar.open(makeRead(buf), buf.length, 'password');
  ok(arc.headerEncrypted === true, 'header encryption flagged');
  ok(arc.entries.length === 2, 'file list decrypted (2 entries)');
  for (const e of arc.entries) {
    const out = await Rar.extract(arc, e, makeRead(buf), 'password');
    ok(out.length === e.size && Rar.crc32(out) === e.crc, `${e.path} extracts with matching CRC`);
  }
  const hc = await Rar.headerCryptInfo(makeRead(buf), buf.length);
  const verify = Rar.headerVerifier(hc);
  ok(verify('password') === true && verify('nope') === false, 'header-crypt recovery verifier');
}

async function main() {
  // Ensure fixtures exist.
  if (!fs.existsSync(path.join(FIX, 'stored-rar4.rar'))) {
    execFileSync(process.execPath, [path.join(__dirname, 'make-fixtures.js'), FIX], { stdio: 'inherit' });
  }
  await testStoredRar4();
  await testRar5Examples();
  await testUnpack29Local();
  await testUnpack50Local();
  await testRar4Crypt();
  await testRar5Crypt();
  await testRar5HeaderCrypt();
  console.log(`\n${fail === 0 ? 'OK' : 'FAILED'} — ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(2); });
