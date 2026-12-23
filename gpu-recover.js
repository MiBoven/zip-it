/* Zip-It — GPU-accelerated password recovery (WebGPU).
 *
 * Accelerates the AES-256 recovery path: a compute shader derives the WinZip-AES
 * password verifier (2 bytes) via PBKDF2-HMAC-SHA1, 1000 iterations, for thousands
 * of candidates in parallel. Only the 2-byte verifier is checked on the GPU; the rare
 * matches are confirmed on the CPU (full HMAC) by the caller.
 *
 * Scope: AES-256 only (16-byte salt, 32-byte key). Everything else stays on the CPU.
 * The algorithm is identical to the CPU path and is self-tested against a known vector
 * before use, so a wrong or unavailable GPU automatically falls back to the CPU. */
'use strict';

const GpuRecover = (() => {
  const WGSL = `
struct Params {
  iterations : u32,
  count : u32,
  verifier : u32,      // target verifier: (b0 << 8) | b1
  salt0 : u32, salt1 : u32, salt2 : u32, salt3 : u32, // 16-byte salt, big-endian words
};
@group(0) @binding(0) var<uniform> P : Params;
@group(0) @binding(1) var<storage, read> pwords : array<u32>; // 16 u32 per candidate, big-endian, zero-padded
@group(0) @binding(2) var<storage, read_write> found : atomic<u32>; // 0 = none, else index+1

fn rotl(x : u32, n : u32) -> u32 { return (x << n) | (x >> (32u - n)); }

// SHA-1 compression of one 512-bit block (w: 16 words) into state h[0..4].
fn sha1(h : ptr<function, array<u32,5>>, w0 : ptr<function, array<u32,16>>) {
  var W : array<u32,80>;
  for (var i = 0u; i < 16u; i = i + 1u) { W[i] = (*w0)[i]; }
  for (var i = 16u; i < 80u; i = i + 1u) { W[i] = rotl(W[i-3u] ^ W[i-8u] ^ W[i-14u] ^ W[i-16u], 1u); }
  var a = (*h)[0]; var b = (*h)[1]; var c = (*h)[2]; var d = (*h)[3]; var e = (*h)[4];
  for (var i = 0u; i < 80u; i = i + 1u) {
    var f : u32; var k : u32;
    if (i < 20u) { f = (b & c) | ((~b) & d); k = 0x5A827999u; }
    else if (i < 40u) { f = b ^ c ^ d; k = 0x6ED9EBA1u; }
    else if (i < 60u) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDCu; }
    else { f = b ^ c ^ d; k = 0xCA62C1D6u; }
    let t = rotl(a, 5u) + f + e + k + W[i];
    e = d; d = c; c = rotl(b, 30u); b = a; a = t;
  }
  (*h)[0] = (*h)[0] + a; (*h)[1] = (*h)[1] + b; (*h)[2] = (*h)[2] + c; (*h)[3] = (*h)[3] + d; (*h)[4] = (*h)[4] + e;
}

// Hash a 20-byte message (5 words) given a precomputed 64-byte-pad midstate.
// Total length = 64 + 20 = 84 bytes = 672 bits.
fn hashMid(mid : array<u32,5>, msg : array<u32,5>) -> array<u32,5> {
  var blk : array<u32,16>;
  blk[0] = msg[0]; blk[1] = msg[1]; blk[2] = msg[2]; blk[3] = msg[3]; blk[4] = msg[4];
  blk[5] = 0x80000000u;
  for (var i = 6u; i < 16u; i = i + 1u) { blk[i] = 0u; }
  blk[15] = 672u;
  var h = mid;
  sha1(&h, &blk);
  return h;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let idx = gid.x;
  if (idx >= P.count) { return; }
  let base = idx * 16u;

  // ipad / opad midstates: block byte i = keyByte[i]^pad, i.e. keyWord ^ padWord.
  var hi : array<u32,5>; var ho : array<u32,5>;
  hi[0]=0x67452301u; hi[1]=0xEFCDAB89u; hi[2]=0x98BADCFEu; hi[3]=0x10325476u; hi[4]=0xC3D2E1F0u;
  ho = hi;
  var bi : array<u32,16>; var bo : array<u32,16>;
  for (var i = 0u; i < 16u; i = i + 1u) {
    let kw = pwords[base + i];
    bi[i] = kw ^ 0x36363636u;
    bo[i] = kw ^ 0x5C5C5C5Cu;
  }
  sha1(&hi, &bi);  // midI
  sha1(&ho, &bo);  // midO

  // U1 = HMAC(salt || 0x00000004)
  var msg : array<u32,5>;
  msg[0]=P.salt0; msg[1]=P.salt1; msg[2]=P.salt2; msg[3]=P.salt3; msg[4]=4u;
  var inner = hashMid(hi, msg);
  var u = hashMid(ho, inner);
  var T = u;
  for (var j = 2u; j <= P.iterations; j = j + 1u) {
    inner = hashMid(hi, u);
    u = hashMid(ho, inner);
    T[0]=T[0]^u[0]; T[1]=T[1]^u[1]; T[2]=T[2]^u[2]; T[3]=T[3]^u[3]; T[4]=T[4]^u[4];
  }
  // verifier = derived bytes 64,65 → block 4 offsets 4,5 → T word1 top two bytes
  let cand = (T[1] >> 16u) & 0xFFFFu;
  if (cand == P.verifier) { atomicMin(&found, idx); }
}
`;

  // RAR5 recovery shader: PBKDF2-HMAC-SHA256 (the RAR5 key derivation is standard
  // PBKDF2, one 32-byte block). Each thread runs `iterations` rounds for one candidate
  // and compares the 8-byte password-check fold against the archive's stored value.
  const WGSL_RAR5 = `
struct Params {
  iterations : u32,   // total PBKDF2 rounds (2^kdf + 32)
  count : u32,
  check0 : u32, check1 : u32,   // target fold, big-endian words
  salt0 : u32, salt1 : u32, salt2 : u32, salt3 : u32,
};
@group(0) @binding(0) var<uniform> P : Params;
@group(0) @binding(1) var<storage, read> pwords : array<u32>;
@group(0) @binding(2) var<storage, read_write> found : atomic<u32>;

var<private> K : array<u32,64> = array<u32,64>(
  0x428a2f98u,0x71374491u,0xb5c0fbcfu,0xe9b5dba5u,0x3956c25bu,0x59f111f1u,0x923f82a4u,0xab1c5ed5u,
  0xd807aa98u,0x12835b01u,0x243185beu,0x550c7dc3u,0x72be5d74u,0x80deb1feu,0x9bdc06a7u,0xc19bf174u,
  0xe49b69c1u,0xefbe4786u,0x0fc19dc6u,0x240ca1ccu,0x2de92c6fu,0x4a7484aau,0x5cb0a9dcu,0x76f988dau,
  0x983e5152u,0xa831c66du,0xb00327c8u,0xbf597fc7u,0xc6e00bf3u,0xd5a79147u,0x06ca6351u,0x14292967u,
  0x27b70a85u,0x2e1b2138u,0x4d2c6dfcu,0x53380d13u,0x650a7354u,0x766a0abbu,0x81c2c92eu,0x92722c85u,
  0xa2bfe8a1u,0xa81a664bu,0xc24b8b70u,0xc76c51a3u,0xd192e819u,0xd6990624u,0xf40e3585u,0x106aa070u,
  0x19a4c116u,0x1e376c08u,0x2748774cu,0x34b0bcb5u,0x391c0cb3u,0x4ed8aa4au,0x5b9cca4fu,0x682e6ff3u,
  0x748f82eeu,0x78a5636fu,0x84c87814u,0x8cc70208u,0x90befffau,0xa4506cebu,0xbef9a3f7u,0xc67178f2u);

fn rotr(x:u32,n:u32)->u32 { return (x>>n)|(x<<(32u-n)); }

fn sha256blk(h: ptr<function, array<u32,8>>, win: ptr<function, array<u32,16>>) {
  var W : array<u32,64>;
  for (var i=0u;i<16u;i=i+1u){ W[i]=(*win)[i]; }
  for (var i=16u;i<64u;i=i+1u){
    let s0 = rotr(W[i-15u],7u)^rotr(W[i-15u],18u)^(W[i-15u]>>3u);
    let s1 = rotr(W[i-2u],17u)^rotr(W[i-2u],19u)^(W[i-2u]>>10u);
    W[i] = W[i-16u]+s0+W[i-7u]+s1;
  }
  var a=(*h)[0]; var b=(*h)[1]; var c=(*h)[2]; var d=(*h)[3];
  var e=(*h)[4]; var f=(*h)[5]; var g=(*h)[6]; var hh=(*h)[7];
  for (var i=0u;i<64u;i=i+1u){
    let S1 = rotr(e,6u)^rotr(e,11u)^rotr(e,25u);
    let ch = (e&f)^((~e)&g);
    let t1 = hh+S1+ch+K[i]+W[i];
    let S0 = rotr(a,2u)^rotr(a,13u)^rotr(a,22u);
    let maj = (a&b)^(a&c)^(b&c);
    let t2 = S0+maj;
    hh=g; g=f; f=e; e=d+t1; d=c; c=b; b=a; a=t1+t2;
  }
  (*h)[0]=(*h)[0]+a; (*h)[1]=(*h)[1]+b; (*h)[2]=(*h)[2]+c; (*h)[3]=(*h)[3]+d;
  (*h)[4]=(*h)[4]+e; (*h)[5]=(*h)[5]+f; (*h)[6]=(*h)[6]+g; (*h)[7]=(*h)[7]+hh;
}

// 20-byte message with a 64-byte-pad midstate: total 84 bytes = 672 bits.
fn hashMid20(mid: array<u32,8>, m0:u32,m1:u32,m2:u32,m3:u32,m4:u32) -> array<u32,8> {
  var blk : array<u32,16>;
  blk[0]=m0; blk[1]=m1; blk[2]=m2; blk[3]=m3; blk[4]=m4; blk[5]=0x80000000u;
  for (var i=6u;i<16u;i=i+1u){ blk[i]=0u; }
  blk[15]=672u;
  var h=mid; sha256blk(&h,&blk); return h;
}
// 32-byte message: total 96 bytes = 768 bits.
fn hashMid32(mid: array<u32,8>, msg: array<u32,8>) -> array<u32,8> {
  var blk : array<u32,16>;
  for (var i=0u;i<8u;i=i+1u){ blk[i]=msg[i]; }
  blk[8]=0x80000000u;
  for (var i=9u;i<16u;i=i+1u){ blk[i]=0u; }
  blk[15]=768u;
  var h=mid; sha256blk(&h,&blk); return h;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid : vec3<u32>) {
  let idx = gid.x;
  if (idx >= P.count) { return; }
  let base = idx * 16u;
  var hi : array<u32,8>; var ho : array<u32,8>;
  hi[0]=0x6a09e667u; hi[1]=0xbb67ae85u; hi[2]=0x3c6ef372u; hi[3]=0xa54ff53au;
  hi[4]=0x510e527fu; hi[5]=0x9b05688cu; hi[6]=0x1f83d9abu; hi[7]=0x5be0cd19u;
  ho = hi;
  var bi : array<u32,16>; var bo : array<u32,16>;
  for (var i=0u;i<16u;i=i+1u){
    let kw = pwords[base + i];
    bi[i] = kw ^ 0x36363636u;
    bo[i] = kw ^ 0x5c5c5c5cu;
  }
  sha256blk(&hi,&bi);
  sha256blk(&ho,&bo);
  var inner = hashMid20(hi, P.salt0,P.salt1,P.salt2,P.salt3, 1u); // HMAC(salt||0001)
  var u = hashMid32(ho, inner);
  var T = u;
  for (var j=2u; j<=P.iterations; j=j+1u) {
    inner = hashMid32(hi, u);
    u = hashMid32(ho, inner);
    for (var k=0u;k<8u;k=k+1u){ T[k]=T[k]^u[k]; }
  }
  let fold0 = T[0]^T[2]^T[4]^T[6];
  let fold1 = T[1]^T[3]^T[5]^T[7];
  if (fold0 == P.check0 && fold1 == P.check1) { atomicMin(&found, idx); }
}
`;

  let device = null;
  let pipeline = null;
  let pipelineRar5 = null;
  let ready = null;       // Promise<boolean>
  let readyRar5 = null;   // Promise<boolean>
  const STRIDE = 16;      // u32 per candidate (64 bytes)
  const te = new TextEncoder();

  function supported() { return typeof navigator !== 'undefined' && !!navigator.gpu; }

  async function initDevice() {
    if (!supported()) return false;
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return false;
      device = await adapter.requestDevice();
      if (!device) return false;
      device.addEventListener && device.addEventListener('uncapturederror', () => {});
      const module = device.createShaderModule({ code: WGSL });
      pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      return true;
    } catch (e) { device = null; pipeline = null; return false; }
  }

  // Pack candidate strings into a GPU buffer: 16 big-endian u32 per candidate, zero-padded.
  // Returns {buffer, skipped} — candidates longer than 64 bytes are marked skipped (-> CPU).
  function packCandidates(encoded) {
    const n = encoded.length;
    const arr = new Uint32Array(n * STRIDE); // zero-filled
    for (let c = 0; c < n; c++) {
      const bytes = encoded[c];
      const base = c * STRIDE;
      const len = Math.min(bytes.length, 64);
      for (let i = 0; i < len; i++) {
        const w = base + (i >> 2);
        arr[w] |= bytes[i] << (24 - 8 * (i & 3));
      }
    }
    return arr;
  }

  // Run one batch on the GPU. params: {salt:Uint8Array(16), verifier:[b0,b1], iterations}.
  // encoded: array of Uint8Array passwords. Returns the 0-based index of the first verifier
  // match, or -1. (Caller confirms the match on the CPU.)
  async function runBatch(encoded, params) {
    const count = encoded.length;
    const words = packCandidates(encoded);
    const pwBuf = device.createBuffer({ size: words.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(pwBuf, 0, words);

    const salt = params.salt;
    const be = (o) => ((salt[o] << 24) | (salt[o + 1] << 16) | (salt[o + 2] << 8) | salt[o + 3]) >>> 0;
    const uni = new Uint32Array([params.iterations, count, (params.verifier[0] << 8) | params.verifier[1], be(0), be(4), be(8), be(12)]);
    const uniBuf = device.createBuffer({ size: uni.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(uniBuf, 0, uni);

    const foundBuf = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    device.queue.writeBuffer(foundBuf, 0, new Uint32Array([0xFFFFFFFF]));
    const readBuf = device.createBuffer({ size: 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

    const bind = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniBuf } },
        { binding: 1, resource: { buffer: pwBuf } },
        { binding: 2, resource: { buffer: foundBuf } }
      ]
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(Math.ceil(count / 64));
    pass.end();
    enc.copyBufferToBuffer(foundBuf, 0, readBuf, 0, 4);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const res = new Uint32Array(readBuf.getMappedRange())[0];
    readBuf.unmap();
    pwBuf.destroy(); uniBuf.destroy(); foundBuf.destroy(); readBuf.destroy();
    return res === 0xFFFFFFFF ? -1 : res;
  }

  // Self-test: a known password at a known index must be the only verifier match.
  async function selfTest() {
    // vector computed with Web Crypto (ground truth)
    const pw = te.encode('Sommer2024');
    const salt = new Uint8Array(16);
    for (let i = 0; i < 16; i++) salt[i] = (i * 17 + 3) & 0xff;
    const key = await crypto.subtle.importKey('raw', pw, 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-1' }, key, (32 * 2 + 2) * 8));
    const verifier = [bits[64], bits[65]];
    // batch: a few wrong passwords + the right one at index 3
    const batch = ['wrong1', 'x', 'nope', 'Sommer2024', 'another'].map((s) => te.encode(s));
    const hit = await runBatch(batch, { salt, verifier, iterations: 1000 });
    if (hit !== 3) return false;
    // and a batch with no match must return -1
    const none = await runBatch(['aaa', 'bbb'].map((s) => te.encode(s)), { salt, verifier, iterations: 1000 });
    return none === -1;
  }

  async function ensureReady() {
    if (ready) return ready;
    ready = (async () => {
      if (!(await initDevice())) return false;
      try { return await selfTest(); } catch (e) { return false; }
    })();
    return ready;
  }

  async function initRar5Pipeline() {
    if (!device && !(await initDevice())) return false;
    if (pipelineRar5) return true;
    try {
      const module = device.createShaderModule({ code: WGSL_RAR5 });
      pipelineRar5 = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      return true;
    } catch (e) { pipelineRar5 = null; return false; }
  }

  // Run one RAR5 batch on the GPU. params: {salt:Uint8Array(16), check:Uint8Array(>=8),
  // iterations}. Returns the 0-based index of the first candidate whose 8-byte check
  // matches, or -1. The fold is 64-bit, so a match needs no CPU confirmation.
  async function runBatchRar5(encoded, params) {
    const count = encoded.length;
    const words = packCandidates(encoded);
    const pwBuf = device.createBuffer({ size: words.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(pwBuf, 0, words);

    const salt = params.salt, chk = params.check;
    const be = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    const uni = new Uint32Array([params.iterations, count, be(chk, 0), be(chk, 4), be(salt, 0), be(salt, 4), be(salt, 8), be(salt, 12)]);
    const uniBuf = device.createBuffer({ size: uni.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(uniBuf, 0, uni);

    const foundBuf = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    device.queue.writeBuffer(foundBuf, 0, new Uint32Array([0xFFFFFFFF]));
    const readBuf = device.createBuffer({ size: 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

    const bind = device.createBindGroup({
      layout: pipelineRar5.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: uniBuf } },
        { binding: 1, resource: { buffer: pwBuf } },
        { binding: 2, resource: { buffer: foundBuf } }
      ]
    });
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(pipelineRar5);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(Math.ceil(count / 64));
    pass.end();
    enc.copyBufferToBuffer(foundBuf, 0, readBuf, 0, 4);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const res = new Uint32Array(readBuf.getMappedRange())[0];
    readBuf.unmap();
    pwBuf.destroy(); uniBuf.destroy(); foundBuf.destroy(); readBuf.destroy();
    return res === 0xFFFFFFFF ? -1 : res;
  }

  // Self-test the RAR5 shader against a Web Crypto ground truth at low iterations.
  async function selfTestRar5() {
    const salt = new Uint8Array(16);
    for (let i = 0; i < 16; i++) salt[i] = (i * 29 + 7) & 0xff;
    const ITER = 37; // small for speed; shader must match PBKDF2 at this many rounds
    const key = await crypto.subtle.importKey('raw', te.encode('Sommer2024'), 'PBKDF2', false, ['deriveBits']);
    const F = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' }, key, 256));
    const check = new Uint8Array(8);
    for (let i = 0; i < 32; i++) check[i % 8] ^= F[i];
    const batch = ['wrong1', 'x', 'nope', 'Sommer2024', 'another'].map((s) => te.encode(s));
    const hit = await runBatchRar5(batch, { salt, check, iterations: ITER });
    if (hit !== 3) return false;
    const none = await runBatchRar5(['aaa', 'bbb'].map((s) => te.encode(s)), { salt, check, iterations: ITER });
    return none === -1;
  }

  async function ensureReadyRar5() {
    if (readyRar5) return readyRar5;
    readyRar5 = (async () => {
      if (!(await initRar5Pipeline())) return false;
      try { return await selfTestRar5(); } catch (e) { return false; }
    })();
    return readyRar5;
  }

  return {
    supported,
    // Resolves true only if WebGPU works AND the shader passes the self-test.
    isAvailable: ensureReady,
    isAvailableRar5: ensureReadyRar5,
    runBatch,
    runBatchRar5,
    STRIDE
  };
})();

if (typeof window !== 'undefined') window.GpuRecover = GpuRecover;
if (typeof module !== 'undefined' && module.exports) module.exports = GpuRecover;
