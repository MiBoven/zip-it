# Changelog

### 0.15.0 — 2026-12-23 — Much faster RAR5 password recovery (native crypto + GPU)
- **RAR5 recovery now uses the browser's native, hardware-accelerated crypto** (`crypto.subtle` PBKDF2-HMAC-SHA256) and checks many candidates at once — on the order of ~30× faster than the previous pure-JS loop, in any browser
- **GPU acceleration for RAR5** (WebGPU): a from-scratch SHA-256 / PBKDF2 compute shader runs thousands of candidates in parallel. The “Use GPU” switch now lights up for encrypted RAR5 archives (including header-encrypted ones), not just ZIP-AES. Self-tested against a known vector before use, with automatic CPU fallback if the GPU can't run it
- Fixed the wildly optimistic time estimate for RAR recovery (it had used the fast ZIP rate); RAR4/RAR5, CPU/GPU now each show a realistic estimate
- Note: RAR never uses ZipCrypto — it's always AES with a deliberately slow key derivation, so recovery is still a brute-force/dictionary effort; these changes make each guess much cheaper

### 0.14.0 — 2026-12-23 — Open & recover header-encrypted RAR5 archives
- **Open RAR5 archives whose whole file list is encrypted** (`-hp`): until now these showed “0 files” and gave no way in, because even the names are AES-256 encrypted. Zip-It now detects the archive encryption header, asks for the password, decrypts each block header, and lists and extracts normally — clean-room, reusing the RAR5 key derivation
- **Password recovery works on them too**, even though nothing can be listed yet: candidates are checked against the archive's built-in password-check value (fast and content-independent)
- RAR4 archives with encrypted headers are now reported with a clear message instead of appearing empty
- Still to come: header-encrypted **RAR4** extraction, solid RAR5, and the rarer ARM/audio filters and PPMd

### 0.13.0 — 2026-12-23 — Open & recover encrypted RAR5 archives
- **Open password-protected RAR5 archives** (AES-256): a self-written key derivation (PBKDF2-HMAC-SHA256, with a from-scratch SHA-256) and AES-256-CBC — clean-room. Works for stored and compressed entries, including delta/x86 filtered ones
- **Password recovery for RAR5** too: it uses the archive's built-in password-check value, so candidates are tested without decrypting any file data (fast and content-independent)
- Still to come: header-encrypted RAR (`-hp`) for both RAR4 and RAR5, solid RAR5, and the rarer ARM/audio filters and PPMd

### 0.12.0 — 2026-12-23 — RAR5 filters (delta & x86)
- RAR5 archives that use a **delta** filter or an **x86 (E8/E8E9)** filter now decompress correctly — these are common for multimedia data and executables. Clean-room implementation, validated against dedicated test archives
- Remaining RAR5 gaps: solid and encrypted archives, and the rarer ARM/audio filters — each is reported with a clear message

### 0.11.0 — 2026-12-23 — Decompress RAR5 archives
- **Decompress RAR5 archives** (the modern RAR format, “v50” compression): a self-written LZ + Huffman decoder with slot-coded lengths and distances, validated against real multi-block archives — clean-room, no third-party libraries
- Zip-It now reads both **RAR4 and RAR5**: listing, stored and compressed extraction (RAR4 also encrypted, with password recovery)
- Still to come for RAR5: encrypted and solid archives, and entries using a VM filter or PPMd — each is reported with a clear message rather than failing silently

### 0.10.0 — 2026-12-23 — Open & recover encrypted RAR4 archives
- **Open password-protected RAR4 archives** (AES-128, data-only encryption): enter the password and extract, for both compressed (v29) and stored entries. Uses a self-written RAR4 key derivation (SHA-1 over 262,144 rounds, password as UTF-16LE + salt) and AES-128-CBC — clean-room, no third-party libraries
- **Password recovery now also works for RAR4** (dictionary & mask attacks), next to ZIP. For RAR it runs on the CPU for now (the WebGPU path stays ZIP / AES-256 only)
- A wrong password is reported clearly, and extraction verifies the CRC-32 of the result
- Not yet: header-encrypted RAR (`-hp`, where the file list itself is hidden), RAR5 encryption, and encrypted entries that need a VM filter or PPMd

### 0.9.0 — 2026-12-23 — Read RAR archives (RAR4 & RAR5) + RAR4 decompression
- **Open and list RAR archives** — both the classic **RAR4** (1.5–4.x) and the newer **RAR5** format. Zip-It shows the entries (names, sizes, and whether an entry is encrypted) via a new self-written RAR reader (`rar.js`, clean-room, no third-party libraries)
- **Extract uncompressed (stored) entries** from RAR4 and RAR5, with CRC-32 verification
- **Decompress RAR4 / “v29” archives** (RAR 2.9 / 3.x compression) — a self-written LZ + multi-table Huffman decoder (Unpack29), validated against real-world archives (PDF, Word, ODT, …)
- Multi-volume split files are detected and reported clearly. Not yet supported, each with a clear message: encrypted RAR entries, RAR5 compression, VM filters (delta / x86 / …) and PPMd, and the older v15 / v20 compression
- Creating RAR is **not** planned (the RAR compressor is proprietary) — Zip-It reads RAR and continues to create ZIP / TAR / GZ

### 0.8.0 — 2026-11-15 — GPU-accelerated password recovery
- Password recovery can now run on the **graphics card** via WebGPU (desktop, AES-256 archives): a **Use GPU** switch in the recovery dialog. A self-written WGSL compute shader does PBKDF2-HMAC-SHA1 (1000 iterations) for thousands of candidates per dispatch and checks the 2-byte verifier; the rare hits are confirmed on the CPU with the full HMAC
- The shader **self-tests** against a known vector when enabled and **falls back to the CPU** automatically if WebGPU is unavailable or the test fails. The switch only appears for AES-256 archives on browsers that support it
- No speed-up for ZipCrypto (already fast on the CPU) or AES-128/192, which keep using the CPU. GPU acceleration doesn't make a genuinely strong password recoverable — it mainly speeds up dictionary and mask attacks and makes larger masks feasible
- Pause/resume and saved progress work the same on GPU and CPU (identical candidate order), so you can switch between them

### 0.7.1 — 2026-11-15 — Help panel, setting explanations & safer clipboard
- Added a **Help & info** panel to the menu (collapsible sections) covering getting started, packing, unpacking/converting, passwords &amp; encryption, password recovery, compression &amp; formats, and privacy — replaces the earlier “Formats &amp; compression” dialog and folds it in
- Every **Settings** item now has a short explanation (what system files are, what AES-256 vs ZipCrypto means, what verify does, …)
- **Settings → Clear saved recovery progress** removes any paused password-recovery data (it's stored in the browser, keyed to the archive, with no passwords or file contents)
- **Copy password** now clears the clipboard again after 45 s (toggle in Settings), but only if the clipboard still holds that password, so it never wipes something you copied in the meantime

### 0.7.0 — 2026-11-14 — Unpack XZ / LZMA & a formats guide
- **Unpack XZ, TAR.XZ and LZMA** (`.xz`, `.txz`, `.tar.xz`, `.lzma`). Zip-It now includes a self-written LZMA/LZMA2/XZ decoder (no third-party libraries), validated byte-for-byte against the `xz` reference tool. Creating XZ/LZMA is intentionally not offered — a good LZMA compressor is impractical to run in the browser
- GZ and TAR.GZ (gzip) were already supported for both packing and unpacking
- Added a **“Formats & compression” guide** to the menu: what Zip-It can pack/unpack, why already-compressed files (photos, videos, PDFs) barely shrink, lossless vs lossy, which format to pick, and what the compression slider does

### 0.6.0 — 2026-11-14 — Pause & resume password recovery
- Password recovery can now be **paused and resumed** mid-run
- Recovery progress is **saved in the browser**, keyed to the archive (name + size): close the archive or the tab, re-open the same archive, and Zip-It offers to **resume where it left off** — or "Start over" to discard it. Mask attacks seek directly to the saved position; dictionary attacks fast-forward to it
- Progress and resume are cleared automatically once the password is found or the search is exhausted

### 0.5.1 — 2026-11-14 — Repeat-password field polish
- The repeat-password field no longer appears and disappears (which made the page jump). It now stays in place and simply greys out when the password is revealed, and it's the same width as the password field above it

### 0.5.0 — 2026-11-14 — Convert, verify & masked password fields
- **Convert / re-save** an opened archive: change the format (ZIP, TAR.GZ, TAR, GZ) and/or the password — add, change or remove it. The original is left untouched; an encrypted source needs its current password entered first
- **Verify after packing** (optional, off by default): re-reads the finished archive to confirm every entry is intact before you delete the originals
- **Password fields no longer trigger the browser's save-password / autofill prompts**: they're masked plain-text inputs (`-webkit-text-security`) instead of real `password` inputs, so the browser doesn't treat them as login credentials. Masking and the show/hide toggle work exactly as before
- **Recovery dictionary keeps original casing**, so unusual-case common passwords (e.g. `LuckyLuke`) are tried verbatim in addition to the generated capitalisation variants
- ZIP entry timestamps are now read and preserved when converting

### 0.4.0 — 2026-11-14 — Android share sheet & toggle polish
- **Web Share Target**: once installed, Zip-It shows up in Android's "Share" menu. Shared files open in Pack ready to zip; a single shared archive opens straight in Unpack. The service worker receives the files and hands them to the app
- **Password-visibility buttons now show their state**: highlighted (accent colour) while the password is revealed, and a struck-through "eye-off" icon while it's hidden — on both the pack and unpack password fields
- General rule for stateful icon buttons: an active toggle is now visibly highlighted

### 0.3.0 — 2026-11-14 — Password recovery & encryption check
- **Password recovery** for encrypted ZIPs — if you forgot the password, Zip-It tries to find it on your device:
  - "Common passwords" mode runs the common-password list, optionally with variations (capitalisation, digits, years, leet)
  - "I remember part of it" mode takes a pattern (`#` digit, `?` lowercase, `^` uppercase, `@` letter, `*` letter/digit, `!` symbol; `\#` for a literal `#`) and brute-forces only the unknown positions — e.g. `Sommer####`
  - Shows the combination count and a time estimate up front, refuses overly large patterns, runs in a dedicated worker with a progress bar and a working Cancel, and can fill a found password straight into the extract field
  - Works against AES-256 and ZipCrypto; only realistic for weak or partly-remembered passwords
- **Encryption verdict banner** when opening an archive — states plainly whether it's strong (AES-256) or weak (ZipCrypto), so you can judge whether the protection is good enough
- A recovered password is also rated for strength in the result

### 0.2.0 — 2026-11-14 — Extraction, selection & password tools
- **Encryption picker reworded** to "Secure — AES-256" / "Compatible — ZipCrypto (opens on Windows/Mac)"; the choice is remembered as the default. Clears up the Windows `0x80004005` error, which happens because Windows Explorer can't open AES-256 — use ZipCrypto for Explorer compatibility
- **Unpack: subfolder option** (default on) — files extract into a subfolder named after the archive; if the archive already has a single top-level folder, that one is used instead of double-nesting
- **Unpack: partial extraction** — a checkbox per file plus a select-all control; "Extract selected" pulls out only the ticked files (all selected by default)
- **Pack: skip system files** (default on) — `.DS_Store`, `Thumbs.db`, `desktop.ini`, `__MACOSX/`, `._*` etc. are left out; the toggle shows how many were found
- **Repeat-password field** shown while the password is hidden, to catch typos before they lock you out
- **Password-strength check against a common-password list** (lazy-loaded from `data/common-passwords.txt`; ships with a ~550-entry starter list, replaceable with a full top-10000 list)
- **Crack-time estimate now states its assumption** (one high-end graphics card) and notes larger attackers are faster
- **Optional Have I Been Pwned check** via k-anonymity (only a 5-char hash prefix is sent, after a confirmation) — the only network request the app can make
- Settings gained defaults for "skip system files" and "unpack into a subfolder"

### 0.1.0 — 2026-11-14 — Initial release
- Pack files and folders (picker or drag & drop, empty folders kept) into ZIP, TAR.GZ, TAR or GZ
- Compression level slider 0–9 (Store / Fast / Normal / Maximum, default 6) with a self-written Deflate encoder; already-compressed files are stored automatically
- Archive name field with default `zipped-it_[date]-[time]`
- ZIP password protection with AES-256 (WinZip AE-2, default) or ZipCrypto, live password strength meter with crack-time estimate, password generator, show/hide and copy
- Progress bar with cancel, result card with size, ratio, download and share
- Unpack ZIP (Store/Deflate, AES, ZipCrypto, ZIP64), TAR, TAR.GZ / TGZ and GZ; save single files, download all, or extract to a folder
- PWA: installable, offline support, file handler for archives on desktop
- Dark mode by default, dropdown menu with theme toggle, Install app, Settings and About; fullscreen toggle
- No third-party libraries
