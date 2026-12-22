// RS #529: conversationNetwork.downloadWhatsappMedia (textually included into wa_domain_ops after wa_astate_sync).
// Incoming WhatsApp media is E2E ciphertext on the CDN. The op {attachmentId} reads the descriptor the ingest stored in
// message_attachments.metadata_json (wa_meddb.wl), downloads the blob over strict TLS from the FIXED host mmg.whatsapp.net (the history-sync
// downloader hs_dl2: directPath is whitelisted by hs_path_ok, never a URL from the message), then
//   sha256(enc||mac) == file_enc_sha256 -> HKDF-SHA256(media key, info per type) = iv | cipher key | mac key | ref key
//   -> HMAC-SHA256(mac key, iv||ciphertext)[0..10] == trailing MAC -> AES-256-CBC -> sha256(plain) == file_sha256
// and writes the plaintext into <dataDir>/attachments-spool/wa-media-<id>.<ext> (0600, O_EXCL|O_NOFOLLOW temp file + rename). Media bytes never
// leave the worker's linear memory (no JS, no stdout); the media key, the derived keys and the plaintext are zeroed afterwards.
// 0 new Rust: the primitives are the rul-core wa_crypto ones already used by hs_open2 / ob_encrypt.
// Reply {"localPath", "mimeType", "sizeBytes"}; failures are domain errors "wa_media:<code>: <Vietnamese text>" (the UI keys on <code>).

ffi oc_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi oc_mkdir "libc.so.6" "mkdir" (nul, i) -> i32;
ffi mw_lstat "libc.so.6" "lstat" (nul, mut) -> i32;
ffi mw_madvise "libc.so.6" "madvise" (mut, i, i) -> i32;

data K_MW1 str "attachmentId";
data K_MW2 str "attachment_id";
data S_OP_WMEDIA str "conversationNetwork.downloadWhatsappMedia";
data MW_T_IMAGE str "image";
data MW_T_STICKER str "sticker";
data MW_T_VIDEO str "video";
data MW_T_AUDIO str "audio";
data MW_T_FILE str "file";
data MW_T_DOC str "document";
data MW_SPOOL str "/attachments-spool/";
data MW_TMP_PFX str "/attachments-spool/.wa-tmp-";
data MW_REL_PFX str "attachments-spool/";
data MW_HEXL str "0123456789abcdef";
data MW_PART str ".part";
data MW_SPDIR str "/attachments-spool";
data MW_E_BUSY str "wa_media:busy: WhatsApp đang bận đồng bộ hoặc gửi tin, thử lại sau ít giây.";
data MW_E_MEM str "wa_media:memory: Không đủ bộ nhớ để giải mã tệp.";
data MW_E_NF str "wa_media:not_found: Không tìm thấy tệp đính kèm WhatsApp này.";
data MW_E_DB str "wa_media:db: Không đọc được thông tin tệp đính kèm từ cơ sở dữ liệu.";
data MW_E_NOKEY str "wa_media:no_key: Tin nhắn thiếu khoá giải mã (media_key) nên không thể mở tệp này trong RSale. Hãy mở trên điện thoại.";
data MW_E_NOPATH str "wa_media:no_path: Tin nhắn thiếu đường dẫn tải về (direct_path) nên không thể mở tệp này trong RSale. Hãy mở trên điện thoại.";
data MW_E_BADMETA str "wa_media:bad_metadata: Thông tin giải mã của tệp bị hỏng.";
data MW_E_TYPE str "wa_media:unsupported: Loại tệp đính kèm này chưa được hỗ trợ.";
data MW_E_BIG str "wa_media:too_large: Tệp lớn hơn giới hạn 50 MiB nên RSale không giải mã được.";
data MW_E_EXP str "wa_media:expired: Liên kết tải của tệp đã hết hạn. Hãy mở video trên điện thoại hoặc nhờ người gửi gửi lại.";
data MW_E_NET str "wa_media:network: Không tải được tệp từ máy chủ WhatsApp. Kiểm tra mạng rồi thử lại.";
data MW_E_PATH str "wa_media:bad_path: Đường dẫn tải về không hợp lệ.";
data MW_E_CDN str "wa_media:cdn: Cấu hình máy chủ tải tệp không hợp lệ.";
data MW_E_ENC str "wa_media:enc_hash: Tệp tải về không khớp mã băm đã mã hoá (file_enc_sha256), đã bị loại bỏ.";
data MW_E_SHAPE str "wa_media:blob: Tệp tải về không đúng định dạng WhatsApp.";
data MW_E_MAC str "wa_media:bad_mac: Chữ ký (MAC) của tệp không hợp lệ, tệp đã bị loại bỏ.";
data MW_E_DEC str "wa_media:decrypt: Giải mã tệp thất bại.";
data MW_E_PLAIN str "wa_media:plain_hash: Tệp sau giải mã không khớp mã băm gốc (file_sha256), đã bị loại bỏ.";
data MW_E_IO str "wa_media:io: Không ghi được tệp vào thư mục tạm của RSale.";
data R_MW_LP str ",\"ok\":{\"localPath\":";
data R_MW_MT str ",\"mimeType\":";
data R_MW_SZ str ",\"sizeBytes\":";
data MW_X_MP4 str "mp4";
data MW_X_3GP str "3gp";
data MW_X_WEBM str "webm";
data MW_X_MOV str "mov";
data MW_X_JPG str "jpg";
data MW_X_PNG str "png";
data MW_X_WEBP str "webp";
data MW_X_GIF str "gif";
data MW_X_OGG str "ogg";
data MW_X_MP3 str "mp3";
data MW_X_M4A str "m4a";
data MW_X_AAC str "aac";
data MW_X_PDF str "pdf";
data MW_X_BIN str "bin";
data MW_M_MP4 str "video/mp4";
data MW_M_3GP str "video/3gpp";
data MW_M_WEBM str "video/webm";
data MW_M_MOV str "video/quicktime";
data MW_M_JPG str "image/jpeg";
data MW_M_PNG str "image/png";
data MW_M_WEBP str "image/webp";
data MW_M_GIF str "image/gif";
data MW_M_OGG str "audio/ogg";
data MW_M_MP3 str "audio/mpeg";
data MW_M_M4A str "audio/mp4";
data MW_M_AAC str "audio/aac";
data MW_M_PDF str "application/pdf";

// ---------- base64 (standard or URL-safe alphabet, padding optional) ----------
func mw_b64v(c) {
  if (c >= 65 && c <= 90) { return c - 65; }
  if (c >= 97 && c <= 122) { return c - 71; }
  if (c >= 48 && c <= 57) { return c + 4; }
  if (c == 43 || c == 45) { return 62; }
  if (c == 47 || c == 95) { return 63; }
  return 0 - 1;
}

// mem[src..src+n) -> mem[dst..), at most cap bytes. Decoded length, or -1 (bad character / bad length / does not fit).
func mw_b64d(src, n, dst, cap) {
  while (n > 0 && mem[src + n - 1] == 61) { n -= 1; }
  if (n <= 0 || (n & 3) == 1) { return 0 - 1; }
  let o = 0; let acc = 0; let bits = 0; let i = 0;
  while (i < n) {
    let v = mw_b64v(mem[src + i]);
    if (v < 0) { return 0 - 1; }
    acc = ((acc << 6) | v) & 0xFFFFFF;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (o >= cap) { return 0 - 1; }
      mem[dst + o] = (acc >> bits) & 255;
      o += 1;
    }
    i += 1;
  }
  return o;
}

// text of a column of exact byte length n at o: its decoded 32 B hash at dst. 1 ok, 0 absent, -1 malformed.
func mw_hash(o, n, dst) {
  if (n <= 0) { return 0; }
  if (mw_b64d(o, n, dst, 32) != 32) { zero(dst, 32); return 0 - 1; }
  return 1;
}

// 1 image / sticker, 2 video, 3 audio, 4 document / file, 0 unsupported (WhatsApp media HKDF info table, same as ob_encrypt)
func mw_kind() {
  let t = MW_TYPE; let n = ld64le(MW_TYL);
  if (eq_mem_cd(t, n, MW_T_IMAGE.off, MW_T_IMAGE.len) || eq_mem_cd(t, n, MW_T_STICKER.off, MW_T_STICKER.len)) { return 1; }
  if (eq_mem_cd(t, n, MW_T_VIDEO.off, MW_T_VIDEO.len)) { return 2; }
  if (eq_mem_cd(t, n, MW_T_AUDIO.off, MW_T_AUDIO.len)) { return 3; }
  if (eq_mem_cd(t, n, MW_T_FILE.off, MW_T_FILE.len) || eq_mem_cd(t, n, MW_T_DOC.off, MW_T_DOC.len)) { return 4; }
  return 0;
}

// the stored mime type (parameters after ';' ignored) equals data d
func mw_mime_is(d, dn) {
  let n = ld64le(MW_MIL);
  if (n < dn) { return 0; }
  let i = 0;
  while (i < dn) { if (mem[MW_MIME + i] != cd[d + i]) { return 0; } i += 1; }
  return n == dn || mem[MW_MIME + dn] == 59;
}

// file extension for the spool file: from the mime type, else from the kind
func mw_ext(p, kind) {
  if (mw_mime_is(MW_M_MP4.off, MW_M_MP4.len)) { return ap_cd(p, MW_X_MP4.off, MW_X_MP4.len); }
  if (mw_mime_is(MW_M_3GP.off, MW_M_3GP.len)) { return ap_cd(p, MW_X_3GP.off, MW_X_3GP.len); }
  if (mw_mime_is(MW_M_WEBM.off, MW_M_WEBM.len)) { return ap_cd(p, MW_X_WEBM.off, MW_X_WEBM.len); }
  if (mw_mime_is(MW_M_MOV.off, MW_M_MOV.len)) { return ap_cd(p, MW_X_MOV.off, MW_X_MOV.len); }
  if (mw_mime_is(MW_M_JPG.off, MW_M_JPG.len)) { return ap_cd(p, MW_X_JPG.off, MW_X_JPG.len); }
  if (mw_mime_is(MW_M_PNG.off, MW_M_PNG.len)) { return ap_cd(p, MW_X_PNG.off, MW_X_PNG.len); }
  if (mw_mime_is(MW_M_WEBP.off, MW_M_WEBP.len)) { return ap_cd(p, MW_X_WEBP.off, MW_X_WEBP.len); }
  if (mw_mime_is(MW_M_GIF.off, MW_M_GIF.len)) { return ap_cd(p, MW_X_GIF.off, MW_X_GIF.len); }
  if (mw_mime_is(MW_M_OGG.off, MW_M_OGG.len)) { return ap_cd(p, MW_X_OGG.off, MW_X_OGG.len); }
  if (mw_mime_is(MW_M_MP3.off, MW_M_MP3.len)) { return ap_cd(p, MW_X_MP3.off, MW_X_MP3.len); }
  if (mw_mime_is(MW_M_M4A.off, MW_M_M4A.len)) { return ap_cd(p, MW_X_M4A.off, MW_X_M4A.len); }
  if (mw_mime_is(MW_M_AAC.off, MW_M_AAC.len)) { return ap_cd(p, MW_X_AAC.off, MW_X_AAC.len); }
  if (mw_mime_is(MW_M_PDF.off, MW_M_PDF.len)) { return ap_cd(p, MW_X_PDF.off, MW_X_PDF.len); }
  if (kind == 1) { return ap_cd(p, MW_X_JPG.off, MW_X_JPG.len); }
  if (kind == 2) { return ap_cd(p, MW_X_MP4.off, MW_X_MP4.len); }
  if (kind == 3) { return ap_cd(p, MW_X_OGG.off, MW_X_OGG.len); }
  return ap_cd(p, MW_X_BIN.off, MW_X_BIN.len);
}

// <dataDir>/attachments-spool/<sha256_hex>.<ext> -> MW_P1 (final),
// <dataDir>/attachments-spool/.wa-tmp-<aid>.part -> MW_P2 (temp),
// attachments-spool/<sha256_hex>.<ext> -> MW_LP (relative path for DB).
// Requires HS_HASH[0..32] to hold sha256(plaintext). 1 ok, 0 when the data dir is unusable.
func mw_paths(aid, kind) {
  let dd = ld64le(ST_DD_LEN);
  if (dd <= 0 || dd > 3000) { return 0; }
  // Build relative path at MW_LP: attachments-spool/<64_hex>.<ext>
  let r = ap_cd(MW_LP, MW_REL_PFX.off, MW_REL_PFX.len);
  let i = 0;
  while (i < 32) {
    let b = mem[HS_HASH + i];
    mem[r] = cd[MW_HEXL.off + ((b >> 4) & 15)];
    mem[r + 1] = cd[MW_HEXL.off + (b & 15)];
    r += 2;
    i += 1;
  }
  mem[r] = 46; r += 1;
  r = mw_ext(r, kind);
  mem[r] = 0;
  let rl = r - MW_LP;
  st64le(MW_LPL, rl);
  // Build absolute path at MW_P1: <dataDir>/<rel>
  cpy(MW_P1, L_DATA_DIR, dd);
  mem[MW_P1 + dd] = 47;
  cpy(MW_P1 + dd + 1, MW_LP, rl);
  let pl = dd + 1 + rl;
  mem[MW_P1 + pl] = 0;
  st64le(MW_PL, pl);
  // Build temp path at MW_P2: <dataDir>/attachments-spool/.wa-tmp-<aid>.part
  cpy(MW_P2, L_DATA_DIR, dd);
  let q = ap_cd(MW_P2 + dd, MW_TMP_PFX.off, MW_TMP_PFX.len);
  q = ap_i(q, aid);
  q = ap_cd(q, MW_PART.off, MW_PART.len);
  mem[q] = 0;
  st64le(MW_TL, q - MW_P2);
  return 1;
}

// verify + decrypt the blob of `tot` bytes at MB_ENC + 16 into MB_PLAIN. Plaintext length, or a negative code:
// -8 sha256(enc), -9 shape, -10 crypto, -11 MAC, -12 decrypt, -13 sha256(plain), -14 plaintext > MB_CAP. The media key at HS_AKEY and the derived keys are zeroed.
func mw_open(kind, tot, fl) {
  let cl = tot - 10;
  if (tot < 26 || (cl & 15) != 0 || cl > MB_CAP + 16) { return 0 - 9; }
  let body = MB_ENC + 16;
  if ((fl & 4) != 0) {
    if (wa_crypto::sha256(body, tot, HS_HASH, 0) < 0) { return 0 - 10; }
    if (!ceq(HS_HASH, HS_AESHA, 32)) { return 0 - 8; }
  }
  let il = 0;
  if (kind == 1) { il = ap_cd(HS_INFO, O_HK_IMG.off, O_HK_IMG.len) - HS_INFO; }
  else if (kind == 2) { il = ap_cd(HS_INFO, O_HK_VID.off, O_HK_VID.len) - HS_INFO; }
  else if (kind == 3) { il = ap_cd(HS_INFO, O_HK_AUD.off, O_HK_AUD.len) - HS_INFO; }
  else { il = ap_cd(HS_INFO, O_HK_DOC.off, O_HK_DOC.len) - HS_INFO; }
  if (wa_crypto::hkdf(sp_mk(HS_AKEY, 32), sp_mk(HS_AKEY, 0), sp_mk(HS_INFO, il), sp_mk(HS_DER, 112)) < 0) { return 0 - 10; }
  zero(HS_AKEY, 32);
  cpy(MB_ENC, HS_DER, 16);
  if (wa_crypto::hmac_sha256(sp_mk(HS_DER + 48, 32), sp_mk(MB_ENC, 16 + cl), HS_MAC, 0) < 0) { return 0 - 10; }
  if (!ceq(HS_MAC, body + cl, 10)) { return 0 - 11; }
  let pl = wa_crypto::aes_cbc_decrypt(sp_mk(HS_DER + 16, HS_DER), sp_mk(body, cl), MB_PLAIN, 0);
  zero(HS_DER, 128);
  zero(HS_MAC, 32);
  if (pl <= 0) { return 0 - 12; }
  if (pl > MB_CAP) { zero(MB_PLAIN, pl); return 0 - 14; }
  if (wa_crypto::sha256(MB_PLAIN, pl, HS_HASH, 0) < 0) { zero(MB_PLAIN, pl); return 0 - 10; }
  if ((fl & 2) != 0) {
    if (!ceq(HS_HASH, HS_ASHA, 32)) { zero(MB_PLAIN, pl); return 0 - 13; }
  }
  return pl;
}

// MB_PLAIN[0..n) -> MW_P2 (new file, 0600, no symlink following) -> rename onto MW_P1. 0 ok, -1 io.
func mw_write(n) {
  let pl = ld64le(MW_PL);
  let tl = ld64le(MW_TL);
  // <dataDir>/attachments-spool is created by the app; make sure it exists (EEXIST is fine)
  let dd = ld64le(ST_DD_LEN);
  cpy(L_TMP2, MW_P1, dd);
  let dp = ap_cd(L_TMP2 + dd, MW_SPDIR.off, MW_SPDIR.len);
  mem[dp] = 0;
  oc_mkdir(@mem(L_TMP2, dp - L_TMP2 + 1), 448);
  oc_unlink(@mem(MW_P2, tl + 1));
  // O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, mode 0600
  let fd = ob_i32(oc_open(@mem(MW_P2, tl + 1), 0xA00C1, 384));
  if (fd < 0) { return 0 - 1; }
  let done = 0;
  while (done < n) {
    let want = n - done;
    if (want > 0x100000) { want = 0x100000; }
    let w = dl_write(fd, @mem(MB_PLAIN + done, want), want);
    if (w <= 0 || w > want) { oc_close(fd); oc_unlink(@mem(MW_P2, tl + 1)); return 0 - 1; }
    done += w;
  }
  if (ob_i32(oc_close(fd)) != 0) { oc_unlink(@mem(MW_P2, tl + 1)); return 0 - 1; }
  zaux(0, 160);
  let lrc = ob_i32(mw_lstat(@mem(MW_P1, pl + 1), @aux(0, 160)));
  if (lrc == 0) {
    let mode = aux[24] | (aux[25] << 8) | (aux[26] << 16) | (aux[27] << 24);
    zaux(0, 160);
    oc_unlink(@mem(MW_P2, tl + 1));
    if ((mode & 0xF000) == 0x8000) { return 0; }
    return 0 - 1;
  }
  zaux(0, 160);
  if (ob_i32(dl_rename(@mem(MW_P2, tl + 1), @mem(MW_P1, pl + 1))) != 0) { oc_unlink(@mem(MW_P2, tl + 1)); return 0 - 1; }
  return 0;
}

// RS #542: return media / transient pages in wam.mem and wam.io to the OS (MADV_DONTNEED = 4) after each media download
// so idle RSS stays near baseline and no decrypted plaintext remains in wam.io (used as scratch by wa_crypto::aes_cbc_decrypt).
func mw_release_mem() {
  let cur = region_len(mem);
  let base = MB_PLAIN;
  // When history sync and oversize-frame reassembly are idle, also drop any zero-faulted pages in 0x00800000..MB_PLAIN.
  if (ld64le(HS_ST) == 0 && ld64le(HS_NEW) == 0 && (ld64le(WS_ACC) & 15) != 1 && ld64le(WS_BIGN) == 0) {
    base = WB_END;
  }
  if (base < cur) {
    let len = MB_END - base;
    if (base + len > cur) { len = cur - base; }
    len = (len >> 12) << 12;
    if (len > 0) { mw_madvise(@mem(base, len), len, 4); }
  }
  let icur = (region_len(io) >> 12) << 12;
  if (icur > 0) { mw_madvise(@io(0, icur), icur, 4); }
  return 0;
}

func mw_fail(id_o, id_l, d, dn) {
  hs_wipe_keys();
  zero(HS_ADP, 2048);
  st64le(HS_DPL, 0);
  zero(MW_KB, 128); zero(MW_SB, 128); zero(MW_EB, 128);
  mw_release_mem();
  return reply_domain(id_o, id_l, d, dn);
}

// args {attachmentId} (alias attachment_id). Synchronous: the worker loop is parked while the blob downloads (<= MW_MS) like the history sync.
func op_wa_media(id_o, id_l, asp, osp) {
  let ao = sp_off(asp); let al = sp_len(asp);
  let op_o = sp_off(osp); let op_l = sp_len(osp);
  let v = args_one(ao, al, 5);
  let aid = v < 0 ? 0 - 1 : id_value(v);
  if (aid < 0) { return reply_bad_args(id_o, id_l, op_o, op_l); }
  if (ld64le(ST_DD_LEN) <= 0) { return reply_domain(id_o, id_l, M_NOT_READY.off, M_NOT_READY.len); }
  // the download / decrypt buffers (HS_ADP, HS_AKEY, MB_ENC, MB_PLAIN, the CDN socket) belong to history sync, app-state sync and the outbox
  // while those run; MB_PLAIN also overlays wa_ws's big_ct() buffer (0xC00000..0xDFFFFF) while an oversize Noise frame is being accumulated.
  if (ld64le(HS_ST) != 0 || ld64le(HS_NEW) != 0 || ld64le(OB_ST) != 0 || ld64le(AX_SNP) != 0 || (ld64le(WS_ACC) & 15) == 1 || ld64le(WS_BIGN) != 0) {
    return reply_domain(id_o, id_l, MW_E_BUSY.off, MW_E_BUSY.len);
  }
  if (wa_crypto::ensure(MB_END) < 0) { return reply_domain(id_o, id_l, MW_E_MEM.off, MW_E_MEM.len); }
  st64le(MW_AID, aid);
  let g = wa_db_bridge::db_media_get(aid);
  wa_db_bridge::db_close();
  if (g == 0) { return mw_fail(id_o, id_l, MW_E_NF.off, MW_E_NF.len); }
  if (g == 0 - 2) { return mw_fail(id_o, id_l, MW_E_BADMETA.off, MW_E_BADMETA.len); }   // a column larger than its buffer
  if (g < 0) { return mw_fail(id_o, id_l, MW_E_DB.off, MW_E_DB.len); }
  // descriptor -> binary key / hashes (HS_AKEY, HS_ASHA, HS_AESHA)
  let kl = ld64le(MW_KBL);
  if (kl <= 0) { return mw_fail(id_o, id_l, MW_E_NOKEY.off, MW_E_NOKEY.len); }
  if (mw_b64d(MW_KB, kl, HS_AKEY, 32) != 32) { return mw_fail(id_o, id_l, MW_E_NOKEY.off, MW_E_NOKEY.len); }
  zero(MW_KB, 128);
  if (ld64le(HS_DPL) <= 0) { return mw_fail(id_o, id_l, MW_E_NOPATH.off, MW_E_NOPATH.len); }
  let fl = 1;
  let hs = mw_hash(MW_SB, ld64le(MW_SBL), HS_ASHA);
  let he = mw_hash(MW_EB, ld64le(MW_EBL), HS_AESHA);
  if (hs < 0 || he < 0) { return mw_fail(id_o, id_l, MW_E_BADMETA.off, MW_E_BADMETA.len); }
  if (hs > 0) { fl |= 2; }
  if (he > 0) { fl |= 4; }
  st64le(MW_FL, fl);
  let kind = mw_kind();
  if (kind == 0) { return mw_fail(id_o, id_l, MW_E_TYPE.off, MW_E_TYPE.len); }
  st64le(MW_KIND, kind);
  if (ld64le(MW_SZ) > MB_CAP) { return mw_fail(id_o, id_l, MW_E_BIG.off, MW_E_BIG.len); }
  if (ld64le(ST_DD_LEN) <= 0 || ld64le(ST_DD_LEN) > 3000) { return mw_fail(id_o, id_l, M_NOT_READY.off, M_NOT_READY.len); }
  // download (strict TLS, fixed CDN host)
  let tot = hs_dl2(MB_ENC + 16, MW_ENC_CAP, MW_MS);
  zero(HS_ADP, 2048);
  st64le(HS_DPL, 0);
  if (tot < 0) {
    if (tot == 0 - 9) { return mw_fail(id_o, id_l, MW_E_BIG.off, MW_E_BIG.len); }
    if (tot == 0 - 8) { return mw_fail(id_o, id_l, MW_E_EXP.off, MW_E_EXP.len); }
    if (tot == 0 - 3) { return mw_fail(id_o, id_l, MW_E_PATH.off, MW_E_PATH.len); }
    if (tot == 0 - 2) { return mw_fail(id_o, id_l, MW_E_CDN.off, MW_E_CDN.len); }
    return mw_fail(id_o, id_l, MW_E_NET.off, MW_E_NET.len);
  }
  st64le(MW_TOT, tot);
  let n = mw_open(kind, tot, fl);
  zero(MB_ENC, 16 + tot);
  if (n < 0) {
    hs_wipe_keys();
    if (n == 0 - 14) { return mw_fail(id_o, id_l, MW_E_BIG.off, MW_E_BIG.len); }
    if (n == 0 - 8) { return mw_fail(id_o, id_l, MW_E_ENC.off, MW_E_ENC.len); }
    if (n == 0 - 9) { return mw_fail(id_o, id_l, MW_E_SHAPE.off, MW_E_SHAPE.len); }
    if (n == 0 - 11) { return mw_fail(id_o, id_l, MW_E_MAC.off, MW_E_MAC.len); }
    if (n == 0 - 12) { return mw_fail(id_o, id_l, MW_E_DEC.off, MW_E_DEC.len); }
    if (n == 0 - 13) { return mw_fail(id_o, id_l, MW_E_PLAIN.off, MW_E_PLAIN.len); }
    return mw_fail(id_o, id_l, MW_E_DEC.off, MW_E_DEC.len);
  }
  if (mw_paths(aid, kind) == 0) { zero(MB_PLAIN, n); return mw_fail(id_o, id_l, M_NOT_READY.off, M_NOT_READY.len); }
  hs_wipe_keys();
  st64le(MW_PLEN, n);
  let wr = mw_write(n);
  zero(MB_PLAIN, n);
  mw_release_mem();
  if (wr < 0) { return mw_fail(id_o, id_l, MW_E_IO.off, MW_E_IO.len); }
  let pl = ld64le(MW_PL);
  let rl = ld64le(MW_LPL);
  let dr = wa_db_bridge::db_media_set(aid, sp_mk(MW_LP, rl), sp_mk(MW_MIME, ld64le(MW_MIL)));
  wa_db_bridge::db_close();
  // the file exists even when the row could not be updated: the caller gets the path either way
  let q = ap_cd(rp_begin(id_o, id_l), R_MW_LP.off, R_MW_LP.len);
  q = ap_jstr(q, MW_P1, pl);
  q = ap_cd(q, R_MW_MT.off, R_MW_MT.len);
  if (ld64le(MW_MIL) > 0) { q = ap_jstr(q, MW_MIME, ld64le(MW_MIL)); } else { q = ap_cd(q, S_NULL.off, S_NULL.len); }
  q = ap_cd(q, R_MW_SZ.off, R_MW_SZ.len);
  q = ap_i(q, n);
  q = ap_cd(q, R_RX_END.off, R_RX_END.len);
  return rp_send(q);
}
