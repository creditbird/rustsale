module em_mime;
cap FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #571 Wave 3 + RS #580 Enterprise Email MIME v2:
// Pure-Rul RFC 5322 / RFC 2047 / multi-layer MIME Parser (depth 0..3),
// Dual representation (clean plain text + sanitized HTML spool <= 2 MiB SHA-256 dedup O_NOFOLLOW),
// Zero-XSS HTML + CSS sanitizer, inline cid: attachment spooler (<= 25 MiB, up to 32 slots),
// RFC 5322 Date -> ISO-8601 UTC parser, List-Unsubscribe & Authentication-Results extractor,
// and outbound multipart/mixed MIME builder into smtp.body.

region mem "em.mem" 0 u8 33554432 import;
region io "em.io" 1 u8 50331648 import;
region aux "em.aux" 2 u8 65536 import;
region st "em.st" 3 i64 8192 import;
region sha_msg "sha256.msg" 4 u8 67108864 import;
region sha_key "sha256.key" 5 u8 65536 import;
region sha_out "sha256.out" 6 u8 4096 import;
region sha_st "sha256.state" 7 i64 256 import;
region smtp_cfg "smtp.cfg" 8 u8 65536 import;
region smtp_body "smtp.body" 9 u8 25165824 import;
region smtp_meta "smtp.meta" 10 i64 128 import;

import sha256::init(0) @sha_msg,sha_key,sha_out,sha_st;
import sha256::digest_hex(3) @sha_msg,sha_out,sha_st;
import smtp::set_content_type(2) @smtp_meta;

ffi c_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi c_fstat "libc.so.6" "fstat" (i, mut) -> i32;
ffi c_statx "libc.so.6" "statx" (i, nul, i, i, mut) -> i32;
ffi c_read "libc.so.6" "read" (i, mut, i) -> i64;
ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_fchmod "libc.so.6" "fchmod" (i, i) -> i32;
ffi c_getrandom "libc.so.6" "getrandom" (mut, i, i) -> i64;

data K_FROM str "from";
data K_TO str "to";
data K_CC str "cc";
data K_REPLY_TO str "reply-to";
data K_SUBJECT str "subject";
data K_MSG_ID str "message-id";
data K_IN_REPLY_TO str "in-reply-to";
data K_REFERENCES str "references";
data K_DATE str "date";
data K_CTYPE str "content-type";
data K_CTE str "content-transfer-encoding";
data K_CDISP str "content-disposition";
data K_CID str "content-id";
data K_LIST_UNSUB str "list-unsubscribe";
data K_AUTH_RES str "authentication-results";
data K_RE str "re:";
data K_FWD str "fwd:";
data K_FW str "fw:";
data K_BASE64 str "base64";
data K_QP str "quoted-printable";
data K_MULTIPART str "multipart/";
data K_TEXT_PLAIN str "text/plain";
data K_TEXT_HTML str "text/html";
data K_BOUNDARY str "boundary=";
data K_CHARSET str "charset=";
data K_CS_ASCII str "us-ascii";
data K_CS_L1 str "iso-8859-1";
data K_CS_L9 str "iso-8859-15";
data K_CS_LATIN1 str "latin1";
data K_CS_ASCII2 str "ascii";
data K_CS_L1B str "iso8859-1";
data K_CS_L1C str "iso_8859-1";
data K_CS_L1D str "latin-1";
data K_CS_XCP1252 str "x-cp1252";
data K_CS_L9B str "iso8859-15";
data K_CS_L9C str "iso_8859-15";
data K_CS_UTF8 str "utf-8";
data K_CS_UTF8B str "utf8";
data K_CS_W1252 str "windows-1252";
data K_CS_CP1252 str "cp1252";
data K_CS_W1258 str "windows-1258";
data K_CS_CP1258 str "cp1258";
data K_FILENAME str "filename=";
data K_NAME str "name=";
data K_ATTACHMENT str "attachment";
data K_INLINE str "inline";
data K_SPOOL_REL str "attachments-spool/";
data K_HTML_SPOOL_REL str "email-html-spool/";
data K_HTML_EXT str ".html";
data K_BIN_EXT str "bin";
data K_PNG_EXT str "png";
data K_JPG_EXT str "jpg";
data K_GIF_EXT str "gif";
data K_WEBP_EXT str "webp";
data K_BMP_EXT str "bmp";
data K_SVG_EXT str "svg";
data K_ICO_EXT str "ico";
data K_PDF_EXT str "pdf";
data K_CSV_EXT str "csv";
data K_ZIP_EXT str "zip";
data K_M_PNG str "image/png";
data K_M_JPEG str "image/jpeg";
data K_M_JPG str "image/jpg";
data K_M_GIF str "image/gif";
data K_M_WEBP str "image/webp";
data K_M_BMP str "image/bmp";
data K_M_SVG str "image/svg+xml";
data K_M_ICO1 str "image/x-icon";
data K_M_ICO2 str "image/vnd.microsoft.icon";
data K_M_PDF str "application/pdf";
data K_M_CSV str "text/csv";
data K_M_ZIP str "application/zip";
data K_IMG_PFX str "image/";
data K_VID_PFX str "video/";
data K_AUD_PFX str "audio/";
data K_TYPE_IMAGE str "image";
data K_TYPE_VIDEO str "video";
data K_TYPE_AUDIO str "audio";
data K_TYPE_FILE str "file";
data K_DEF_MIME str "application/octet-stream";
data K_DEF_FNAME str "attachment.bin";
data K_INLINE_PFX str "inline.";
data K_HEX str "0123456789abcdef";
data K_B64_ALPHA str "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
data K_MP_CT_PFX str "multipart/mixed; boundary=\"----=_RSaleEmail_";
data K_MP_BND_PFX str "----=_RSaleEmail_";
data K_MP_TXT_HDR str "Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n";
data K_MP_ATT_1 str "Content-Type: ";
data K_MP_ATT_2 str "; name=\"";
data K_MP_ATT_3 str "\"\r\nContent-Disposition: attachment; filename=\"";
data K_MP_ATT_4 str "\"\r\nContent-Transfer-Encoding: base64\r\n\r\n";

// HTML tag names
data T_HEAD str "head";
data T_TITLE str "title";
data T_STYLE str "style";
data T_SVG str "svg";
data T_MATH str "math";
data T_ANIMATE str "animate";
data T_SET str "set";
data T_SCRIPT str "script";
data T_XML str "xml";
data T_NOSCRIPT str "noscript";
data T_IFRAME str "iframe";
data T_OBJECT str "object";
data T_EMBED str "embed";
data T_APPLET str "applet";
data T_BASE str "base";
data T_FORM str "form";
data T_META str "meta";
data T_LINK str "link";
data T_TABLE str "table";
data T_IMG str "img";
data T_BR str "br";
data T_HR str "hr";
data T_DIV str "div";
data T_TR str "tr";
data T_TD str "td";
data T_TH str "th";
data T_LI str "li";
data T_UL str "ul";
data T_OL str "ol";
data T_PRE str "pre";
data T_BLOCKQUOTE str "blockquote";
data T_SECTION str "section";
data T_ARTICLE str "article";
data T_HEADER str "header";
data T_FOOTER str "footer";
data T_INPUT str "input";
data T_COL str "col";
data T_AREA str "area";
data T_PARAM str "param";
data T_SOURCE str "source";
data T_TRACK str "track";
data T_WBR str "wbr";

// CSS / Sanitizer keywords
data C_DISPLAY str "display";
data C_NONE str "none";
data C_MSO_HIDE str "mso-hide";
data C_ALL str "all";
data C_VISIBILITY str "visibility";
data C_HIDDEN str "hidden";
data C_OPACITY str "opacity";
data C_MAX_HEIGHT str "max-height";
data C_FONT_SIZE str "font-size";
data C_HTTP_EQUIV str "http-equiv";
data C_SRCDOC str "srcdoc";
data C_FORMACTION str "formaction";
data C_XLINK_HREF str "xlink:href";
data C_HREF str "href";
data C_SRC str "src";
data C_SRCSET str "srcset";
data C_ACTION str "action";
data C_BACKGROUND str "background";
data C_BGCOLOR str "bgcolor";
data C_CELLPADDING str "cellpadding";
data C_POSTER str "poster";
data C_DATA str "data";
data C_CITE str "cite";
data C_JS_SCH str "javascript:";
data C_VBS_SCH str "vbscript:";
data C_DATA_HTML str "data:text/html";
data C_DATA_SVG str "data:image/svg+xml";
data C_DATA_JS str "data:text/javascript";
data C_DATA_XHTML str "data:application/xhtml";
data C_HTTP_SCH str "http://";
data C_HTTPS_SCH str "https://";
data C_MAILTO_SCH str "mailto:";
data C_POSITION str "position";
data C_FIXED str "fixed";
data C_ABSOLUTE str "absolute";
data C_EXPRESSION str "expression";
data C_IMPORT str "@import";
data C_BEHAVIOR str "behavior";
data C_MOZ_BIND str "-moz-binding";
data C_URL str "url";
data C_BORDER_RAD str "border-radius";
data C_LIN_GRAD str "linear-gradient";
data C_QUOT_ENT str "&quot;";
data C_AMP_ENT str "&amp;";
data C_LT_ENT str "&lt;";

// Auth-Results keywords
data A_SPF str "spf=";
data A_DKIM str "dkim=";
data A_DMARC str "dmarc=";
data A_SEP str "; ";

// Named HTML entities (without '&' and ';')
data E_AMP str "amp";
data E_LT str "lt";
data E_GT str "gt";
data E_QUOT str "quot";
data E_APOS str "apos";
data E_NBSP str "nbsp";
data E_COLON str "colon";
data E_TAB str "tab";
data E_NEWLINE str "newline";
data E_NDASH str "ndash";
data E_MDASH str "mdash";
data E_LSQUO str "lsquo";
data E_RSQUO str "rsquo";
data E_LDQUO str "ldquo";
data E_RDQUO str "rdquo";
data E_HELLIP str "hellip";
data E_COPY str "copy";
data E_REG str "reg";
data E_TRADE str "trade";
data E_BULL str "bull";
data E_MIDDOT str "middot";
data E_EURO str "euro";
data E_POUND str "pound";
data E_YEN str "yen";
data E_CENT str "cent";
data E_SECT str "sect";
data E_LAQUO str "laquo";
data E_RAQUO str "raquo";
data E_TIMES str "times";
data E_DIVIDE str "divide";
data E_PLUSMN str "plusmn";
data E_DEG str "deg";
data E_RARR str "rarr";
data E_LARR str "larr";
data E_UARR str "uarr";
data E_DARR str "darr";
data E_SHY str "shy";
data E_ZWNJ str "zwnj";
data E_ZWJ str "zwj";
data E_LRM str "lrm";
data E_RLM str "rlm";
data E_AGRAVE str "agrave";
data E_AACUTE str "aacute";
data E_ACIRC str "acirc";
data E_ATILDE str "atilde";
data E_AUML str "auml";
data E_ARING str "aring";
data E_U_AGRAVE str "Agrave";
data E_U_AACUTE str "Aacute";
data E_U_ACIRC str "Acirc";
data E_U_ATILDE str "Atilde";
data E_U_AUML str "Auml";
data E_U_ARING str "Aring";
data E_EGRAVE str "egrave";
data E_EACUTE str "eacute";
data E_ECIRC str "ecirc";
data E_EUML str "euml";
data E_U_EGRAVE str "Egrave";
data E_U_EACUTE str "Eacute";
data E_U_ECIRC str "Ecirc";
data E_U_EUML str "Euml";
data E_IGRAVE str "igrave";
data E_IACUTE str "iacute";
data E_ICIRC str "icirc";
data E_IUML str "iuml";
data E_U_IGRAVE str "Igrave";
data E_U_IACUTE str "Iacute";
data E_U_ICIRC str "Icirc";
data E_U_IUML str "Iuml";
data E_OGRAVE str "ograve";
data E_OACUTE str "oacute";
data E_OCIRC str "ocirc";
data E_OTILDE str "otilde";
data E_OUML str "ouml";
data E_U_OGRAVE str "Ograve";
data E_U_OACUTE str "Oacute";
data E_U_OCIRC str "Ocirc";
data E_U_OTILDE str "Otilde";
data E_U_OUML str "Ouml";
data E_UGRAVE str "ugrave";
data E_UACUTE str "uacute";
data E_UCIRC str "ucirc";
data E_UUML str "uuml";
data E_U_UGRAVE str "Ugrave";
data E_U_UACUTE str "Uacute";
data E_U_UCIRC str "Ucirc";
data E_U_UUML str "Uuml";
data E_YACUTE str "yacute";
data E_YUML str "yuml";
data E_U_YACUTE str "Yacute";
data E_CCEDIL str "ccedil";
data E_U_CCEDIL str "Ccedil";
data E_NTILDE str "ntilde";
data E_U_NTILDE str "Ntilde";

// Month & TZ names for RFC 5322 Date parser
data MO_JAN str "jan";
data MO_FEB str "feb";
data MO_MAR str "mar";
data MO_APR str "apr";
data MO_MAY str "may";
data MO_JUN str "jun";
data MO_JUL str "jul";
data MO_AUG str "aug";
data MO_SEP str "sep";
data MO_OCT str "oct";
data MO_NOV str "nov";
data MO_DEC str "dec";
data TZ_GMT str "gmt";
data TZ_UTC str "utc";
data TZ_UT str "ut";
data TZ_EST str "est";
data TZ_EDT str "edt";
data TZ_CST str "cst";
data TZ_CDT str "cdt";
data TZ_MST str "mst";
data TZ_MDT str "mdt";
data TZ_PST str "pst";
data TZ_PDT str "pdt";

include "em_layout.wl";

// Header buffer scratch inside M_MIME_HDRS (128 KiB: 0x12F000 .. 0x14F000):
//   [0x12F000 .. 0x147000) parsed header storage (96 KiB, allocated linearly)
//   [0x147000 .. 0x14B000) unfolded header line scratch (16 KiB)
//   [0x14B000 .. 0x14F000) boundaries (depth 0..3), part headers & small scratch (16 KiB)
const MH_CS = 0x14ED00;        // 64 B charset name scratch
const MH_CUR = 0x12F000;
const MH_LIM = 0x147000;
const MH_LINE = 0x147000;      // 16 KiB unfolded header line scratch
const MH_BND0 = 0x14B000;      // 256 B depth-0 boundary
const MH_BND1 = 0x14B100;      // 256 B depth-1 boundary
const MH_BND2 = 0x14B200;      // 256 B depth-2 boundary
const MH_BND3 = 0x14B300;      // 256 B depth-3 boundary
const MH_CT0 = 0x14B400;       // 512 B top-level Content-Type
const MH_CT1 = 0x14B600;       // 512 B part Content-Type
const MH_CD1 = 0x14B800;       // 512 B part Content-Disposition
const MH_CID1 = 0x14BA00;      // 512 B part Content-ID (normalized)
const MH_FN1 = 0x14BC00;       // 512 B part filename
const MH_FN2 = 0x14BE00;       // 512 B decoded filename
const MH_URL_NORM = 0x14C000;  // 2 KiB normalized URL scratch for sanitizer
const MH_AUTH_SPF = 0x14C800;  // 64 B authSummary spf value
const MH_AUTH_DKIM = 0x14C840; // 64 B authSummary dkim value
const MH_AUTH_DMARC = 0x14C880;// 64 B authSummary dmarc value
const MH_AUTH_OUT = 0x14C900;  // 512 B assembled authSummary
const MH_DATE_SCR = 0x14CB00;  // 512 B date parser scratch
const MH_CSS_ATTR = 0x14CD00;  // 8 KiB inline style attribute sanitize scratch (0x14CD00..0x14ED00)

// Dynamic buffer partition for HTML decode + sanitize inside M_DYNAMIC (starts at 0x210000):
const HTML_RAW_OFF = 0x210000;     // 2 MiB + 16 KiB raw decoded HTML
const HTML_SAN_OFF = 0x414000;     // 2 MiB + 16 KiB sanitized HTML output
const HTML_MEM_NEED = 0x618000;    // ~6.1 MiB total in em.mem (well under 32 MiB)

// State words inside em.st[80..95) for internal MIME parser cursors
const MS_HDR_POS = 80;
const MS_HAS_PLAIN = 81;
const MS_HAS_HTML = 82;
const MS_TOP_CTE = 83;
const MS_TOP_CT_LEN = 84;
const MS_TOP_IS_MP = 85;
const MS_TOP_BND_LEN = 86;
const MS_TOP_IS_HTML = 87;
const MS_SAN_RICH = 88;
const MS_SAN_REMOTE = 89;
const MS_AUTH_SPF_L = 90;
const MS_AUTH_DKIM_L = 91;
const MS_AUTH_DMARC_L = 92;
const MS_SAN_STYLE_CNT = 93;
const MS_TAG_WASTE = 94;
// Longer than the longest scheme the URL checks compare against.
const URL_SCHEME_CHARS = 64;
// RS #602: bytes find_tag_end may scan past its answer in one pass over a mail before its window shrinks. Real mail
// wastes none; crafted unbalanced quotes would otherwise rescan 16 KiB for every few bytes.
const TAG_WASTE_BUDGET = 1048576;
const TAG_SCAN_MAX = 16384;
const TAG_SCAN_TIGHT = 512;

export func init() {
  sha256::init();
  return 0;
}

func hdr_alloc(n) {
  let p = st[MS_HDR_POS];
  if (n < 0 || p + n + 1 > MH_LIM) { return 0; }
  st[MS_HDR_POS] = p + n + 1;
  return p;
}

func att_alloc(n) {
  let p = st[PM_ATT_STR_POS];
  if (n < 0 || p + n + 1 > M_MIME_ATTS + 131072) { return 0; }
  st[PM_ATT_STR_POS] = p + n + 1;
  return p;
}

func hex_val(c) {
  if (c >= 48 && c <= 57) { return c - 48; }
  if (c >= 65 && c <= 70) { return c - 55; }
  if (c >= 97 && c <= 102) { return c - 87; }
  return -1;
}

func b64_val(c) {
  if (c >= 65 && c <= 90) { return c - 65; }
  if (c >= 97 && c <= 122) { return c - 71; }
  if (c >= 48 && c <= 57) { return c + 4; }
  if (c == 43) { return 62; }
  if (c == 47) { return 63; }
  return -1;
}

func is_ascii_alpha(c) {
  return ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) ? 1 : 0;
}

func is_ascii_alnum(c) {
  return ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) ? 1 : 0;
}

func is_ident_char(c) {
  return (is_ascii_alnum(c) || c == 45 || c == 95) ? 1 : 0;
}

// Decodes base64 bytes from io[io_off..io_off+io_len) into mem[dst_off..dst_off+dst_cap), ignoring whitespace.
func b64_dec_io_to_mem(io_off, io_len, dst_off, dst_cap) {
  let i = 0;
  let op = 0;
  let q0 = 0; let q1 = 0; let q2 = 0; let q3 = 0;
  let qn = 0;
  let pad = 0;
  while (i < io_len) {
    let c = io[io_off + i];
    i += 1;
    if (c == 32 || c == 9 || c == 10 || c == 13) { continue; }
    if (c == 61) {
      if (qn == 2) { q2 = 0; qn = 3; pad += 1; }
      else if (qn == 3) { q3 = 0; qn = 4; pad += 1; }
      else { break; }
    } else {
      let v = b64_val(c);
      if (v < 0) { continue; }
      if (qn == 0) { q0 = v; }
      else if (qn == 1) { q1 = v; }
      else if (qn == 2) { q2 = v; }
      else { q3 = v; }
      qn += 1;
    }
    if (qn == 4) {
      if (op + 1 <= dst_cap) { mem[dst_off + op] = ((q0 << 2) | (q1 >> 4)) & 255; op += 1; }
      if (pad < 2 && op + 1 <= dst_cap) { mem[dst_off + op] = ((q1 << 4) | (q2 >> 2)) & 255; op += 1; }
      if (pad < 1 && op + 1 <= dst_cap) { mem[dst_off + op] = ((q2 << 6) | q3) & 255; op += 1; }
      qn = 0;
      if (pad > 0 || op >= dst_cap) { break; }
    }
  }
  return op;
}

// Decodes base64 bytes from mem[src_off..src_off+src_len) into mem[dst_off..dst_off+dst_cap).
func b64_dec_mem_to_mem(src_off, src_len, dst_off, dst_cap) {
  let i = 0;
  let op = 0;
  let q0 = 0; let q1 = 0; let q2 = 0; let q3 = 0;
  let qn = 0;
  let pad = 0;
  while (i < src_len) {
    let c = mem[src_off + i];
    i += 1;
    if (c == 32 || c == 9 || c == 10 || c == 13) { continue; }
    if (c == 61) {
      if (qn == 2) { q2 = 0; qn = 3; pad += 1; }
      else if (qn == 3) { q3 = 0; qn = 4; pad += 1; }
      else { break; }
    } else {
      let v = b64_val(c);
      if (v < 0) { continue; }
      if (qn == 0) { q0 = v; }
      else if (qn == 1) { q1 = v; }
      else if (qn == 2) { q2 = v; }
      else { q3 = v; }
      qn += 1;
    }
    if (qn == 4) {
      if (op + 1 <= dst_cap) { mem[dst_off + op] = ((q0 << 2) | (q1 >> 4)) & 255; op += 1; }
      if (pad < 2 && op + 1 <= dst_cap) { mem[dst_off + op] = ((q1 << 4) | (q2 >> 2)) & 255; op += 1; }
      if (pad < 1 && op + 1 <= dst_cap) { mem[dst_off + op] = ((q2 << 6) | q3) & 255; op += 1; }
      qn = 0;
      if (pad > 0 || op >= dst_cap) { break; }
    }
  }
  return op;
}

// Decodes Quoted-Printable from io[io_off..io_off+io_len) into mem[dst_off..dst_off+dst_cap).
func qp_dec_io_to_mem(io_off, io_len, dst_off, dst_cap) {
  let i = 0;
  let op = 0;
  while (i < io_len && op < dst_cap) {
    let c = io[io_off + i];
    if (c == 61 && i + 1 < io_len) {
      let n1 = io[io_off + i + 1];
      if (n1 == 13 && i + 2 < io_len && io[io_off + i + 2] == 10) {
        i += 3;
        continue;
      }
      if (n1 == 10) {
        i += 2;
        continue;
      }
      if (i + 2 < io_len) {
        let h1 = hex_val(n1);
        let h2 = hex_val(io[io_off + i + 2]);
        if (h1 >= 0 && h2 >= 0) {
          mem[dst_off + op] = (h1 << 4) | h2;
          op += 1;
          i += 3;
          continue;
        }
      }
    }
    mem[dst_off + op] = c;
    op += 1;
    i += 1;
  }
  return op;
}

// RFC 2047 decoder: decodes =?charset?B|Q?text?= in mem[src_off..src_off+src_len) -> mem[dst_off..dst_off+dst_cap).
export func decode_rfc2047(src_off, src_len, dst_off, dst_cap) {
  let i = 0;
  let op = 0;
  let prev_ew = 0;
  while (i < src_len && op < dst_cap) {
    if (prev_ew && (mem[src_off + i] == 32 || mem[src_off + i] == 9)) {
      let ws_end = i;
      while (ws_end < src_len && (mem[src_off + ws_end] == 32 || mem[src_off + ws_end] == 9)) { ws_end += 1; }
      if (ws_end + 1 < src_len && mem[src_off + ws_end] == 61 && mem[src_off + ws_end + 1] == 63) {
        i = ws_end;
      }
    }
    if (i + 7 < src_len && mem[src_off + i] == 61 && mem[src_off + i + 1] == 63) {
      let q1 = i + 2;
      while (q1 < src_len && mem[src_off + q1] != 63 && q1 - (i + 2) < 32) { q1 += 1; }
      if (q1 + 2 < src_len && mem[src_off + q1] == 63 && mem[src_off + q1 + 2] == 63) {
        let enc = to_lo(mem[src_off + q1 + 1]);
        let pay_st = q1 + 3;
        let pay_en = pay_st;
        while (pay_en + 1 < src_len && !(mem[src_off + pay_en] == 63 && mem[src_off + pay_en + 1] == 61)) {
          pay_en += 1;
        }
        if (pay_en + 1 < src_len && mem[src_off + pay_en] == 63 && mem[src_off + pay_en + 1] == 61 && (enc == 98 || enc == 113)) {
          let word_st = op;
          if (enc == 98) {
            let dl = b64_dec_mem_to_mem(src_off + pay_st, pay_en - pay_st, dst_off + op, dst_cap - op);
            op += dl;
          } else {
            let k = pay_st;
            while (k < pay_en && op < dst_cap) {
              let ch = mem[src_off + k];
              if (ch == 95) { mem[dst_off + op] = 32; op += 1; k += 1; }
              else if (ch == 61 && k + 2 < pay_en) {
                let h1 = hex_val(mem[src_off + k + 1]);
                let h2 = hex_val(mem[src_off + k + 2]);
                if (h1 >= 0 && h2 >= 0) { mem[dst_off + op] = (h1 << 4) | h2; op += 1; k += 3; }
                else { mem[dst_off + op] = ch; op += 1; k += 1; }
              } else { mem[dst_off + op] = ch; op += 1; k += 1; }
            }
          }
          // utf-8 words stay raw: one character may be split across two words. An unsupported charset is
          // treated like in a body (RS #666).
          let mode = charset_mode(src_off + i + 2, q1 - (i + 2));
          if (mode >= 2 || (mode == 1 && !is_utf8_name(src_off + i + 2, q1 - (i + 2)))) { op = word_st + utf8_in_place(dst_off + word_st, op - word_st, dst_cap - word_st, mode); }
          i = pay_en + 2;
          prev_ew = 1;
          continue;
        }
      }
    }
    mem[dst_off + op] = mem[src_off + i];
    op += 1;
    i += 1;
    prev_ew = 0;
  }
  return op;
}

// Strips leading Re:/Fwd:/Fw: prefixes (case-insensitive, repeated) and outer whitespace.
export func normalize_subject(src_off, src_len, dst_off, dst_cap) {
  let st_i = 0;
  let en_i = src_len;
  while (st_i < en_i && (mem[src_off + st_i] <= 32)) { st_i += 1; }
  while (en_i > st_i && (mem[src_off + en_i - 1] <= 32)) { en_i -= 1; }
  let changed = 1;
  while (changed) {
    changed = 0;
    let rem = en_i - st_i;
    if (rem >= 3 && m_eq_ci_cd(src_off + st_i, 3, K_RE.off, K_RE.len)) {
      st_i += 3; changed = 1;
    } else if (rem >= 4 && m_eq_ci_cd(src_off + st_i, 4, K_FWD.off, K_FWD.len)) {
      st_i += 4; changed = 1;
    } else if (rem >= 3 && m_eq_ci_cd(src_off + st_i, 3, K_FW.off, K_FW.len)) {
      st_i += 3; changed = 1;
    }
    while (st_i < en_i && (mem[src_off + st_i] == 32 || mem[src_off + st_i] == 9)) { st_i += 1; }
  }
  let n = en_i - st_i;
  if (n > dst_cap) { n = dst_cap; }
  m_cpy(dst_off, src_off + st_i, n);
  return n;
}

// Case-insensitive substring search in mem[off..off+len) for cd[coff..coff+clen).
func m_find_ci_cd(off, len, coff, clen) {
  let i = 0;
  while (i + clen <= len) {
    if (m_eq_ci_cd(off + i, clen, coff, clen)) { return i; }
    i += 1;
  }
  return -1;
}

// Extract parameter value (e.g., boundary=, filename=, name=) from header span h_sp for param p_sp into mem[dst..dst+cap).
func extract_param(h_sp, p_sp, dst, cap) {
  let hoff = sp_off(h_sp); let hlen = sp_len(h_sp);
  let pname_off = sp_off(p_sp); let pname_len = sp_len(p_sp);
  let scan = 0;
  let pos = -1;
  while (scan + pname_len <= hlen) {
    let f = m_find_ci_cd(hoff + scan, hlen - scan, pname_off, pname_len);
    if (f < 0) { break; }
    let cand = scan + f;
    if (cand == 0 || !is_ident_char(mem[hoff + cand - 1])) {
      pos = cand;
      break;
    }
    scan = cand + 1;
  }
  if (pos < 0) { return 0; }
  let i = pos + pname_len;
  while (i < hlen && (mem[hoff + i] == 32 || mem[hoff + i] == 9)) { i += 1; }
  let quoted = 0;
  if (i < hlen && mem[hoff + i] == 34) { quoted = 1; i += 1; }
  let op = 0;
  while (i < hlen && op < cap) {
    let c = mem[hoff + i];
    if (quoted) {
      if (c == 34) { break; }
      if (c == 92 && i + 1 < hlen) { i += 1; c = mem[hoff + i]; }
    } else {
      if (c == 59 || c == 32 || c == 9 || c == 13 || c == 10) { break; }
    }
    mem[dst + op] = c;
    op += 1;
    i += 1;
  }
  return op;
}

// ---------------- RS #657: stored text is always valid UTF-8 ----------------
// Repairs mem[off..off+len) in place (result <= cap). Small spans use MH_CSS_ATTR so that live
// attachment bytes above M_DYNAMIC are never touched.
func utf8_in_place(off, len, cap, cs) {
  if (len <= 0 || utf8_scan(off, len) == 1) { return len; }
  let scr = MH_CSS_ATTR;
  if (cap > 8192) {
    if (em_ensure_mem(UTF_SCR + cap) < 0) { return 0; }
    scr = UTF_SCR;
  }
  let n = utf8_fix(off, len, sp_mk(scr, cap), cs);
  m_cpy(off, scr, n);
  return n;
}

// Prefix match: RFC 2231 allows a language suffix, as in "utf-8*vi".
func is_utf8_name(off, len) {
  if (len >= 5 && m_eq_ci_cd(off, 5, K_CS_UTF8.off, K_CS_UTF8.len)) { return 1; }
  if (len >= 4 && m_eq_ci_cd(off, 4, K_CS_UTF8B.off, K_CS_UTF8B.len)) { return 1; }
  return 0;
}

func charset_mode(off, name_len) {
  // RS #676: an RFC 2231 language suffix ("iso-8859-1*fr") is not part of the charset name.
  let len = 0;
  while (len < name_len && mem[off + len] != 42) { len += 1; }
  if (len <= 0 || m_eq_ci_cd(off, len, K_CS_ASCII.off, K_CS_ASCII.len) || m_eq_ci_cd(off, len, K_CS_ASCII2.off, K_CS_ASCII2.len)) { return 0; }
  if (m_eq_ci_cd(off, len, K_CS_L9.off, K_CS_L9.len) || m_eq_ci_cd(off, len, K_CS_L9B.off, K_CS_L9B.len) || m_eq_ci_cd(off, len, K_CS_L9C.off, K_CS_L9C.len)) { return 4; }
  if (m_eq_ci_cd(off, len, K_CS_L1.off, K_CS_L1.len) || m_eq_ci_cd(off, len, K_CS_L1B.off, K_CS_L1B.len)) { return 2; }
  if (m_eq_ci_cd(off, len, K_CS_L1C.off, K_CS_L1C.len) || m_eq_ci_cd(off, len, K_CS_L1D.off, K_CS_L1D.len)) { return 2; }
  if (m_eq_ci_cd(off, len, K_CS_LATIN1.off, K_CS_LATIN1.len) || m_eq_ci_cd(off, len, K_CS_XCP1252.off, K_CS_XCP1252.len)) { return 2; }
  if (m_eq_ci_cd(off, len, K_CS_W1252.off, K_CS_W1252.len) || m_eq_ci_cd(off, len, K_CS_CP1252.off, K_CS_CP1252.len)) { return 2; }
  if (m_eq_ci_cd(off, len, K_CS_W1258.off, K_CS_W1258.len) || m_eq_ci_cd(off, len, K_CS_CP1258.off, K_CS_CP1258.len)) { return 3; }
  return 1;
}

// Charset mode declared by a Content-Type value in mem[ct_off..ct_off+ct_len).
func content_type_charset(ct_off, ct_len) {
  if (ct_len <= 0) { return 0; }
  let n = extract_param(sp_mk(ct_off, ct_len), sp_mk(K_CHARSET.off, K_CHARSET.len), MH_CS, 40);
  return charset_mode(MH_CS, n);
}

// Extracts bare lowercase email address and optional display name from From header in mem[hoff..hoff+hlen).
func parse_from_addr(hoff, hlen) {
  let lt = -1;
  let gt = -1;
  let i = 0;
  while (i < hlen) {
    if (mem[hoff + i] == 60) { lt = i; }
    else if (mem[hoff + i] == 62 && lt >= 0) { gt = i; break; }
    i += 1;
  }
  let e_st = 0; let e_en = hlen;
  let n_st = 0; let n_en = 0;
  if (lt >= 0 && gt > lt) {
    e_st = lt + 1; e_en = gt;
    n_st = 0; n_en = lt;
  }
  while (e_st < e_en && mem[hoff + e_st] <= 32) { e_st += 1; }
  while (e_en > e_st && mem[hoff + e_en - 1] <= 32) { e_en -= 1; }
  let elen = e_en - e_st;
  if (elen > 320) { elen = 320; }
  let ep = hdr_alloc(elen);
  if (ep > 0) {
    i = 0;
    while (i < elen) { mem[ep + i] = to_lo(mem[hoff + e_st + i]); i += 1; }
    mem[ep + elen] = 0;
    st[PM_FROM_EMAIL] = sp_mk(ep, elen);
  }
  while (n_st < n_en && (mem[hoff + n_st] <= 32 || mem[hoff + n_st] == 34)) { n_st += 1; }
  while (n_en > n_st && (mem[hoff + n_en - 1] <= 32 || mem[hoff + n_en - 1] == 34)) { n_en -= 1; }
  if (n_en > n_st) {
    let dl = decode_rfc2047(hoff + n_st, n_en - n_st, M_TMP2, 512);
    dl = utf8_in_place(M_TMP2, dl, 512, dl >= 512 ? UTF_CUT : 0);
    // Strip outer quotes if RFC 2047 decoded name was quoted
    let ds = 0; let de = dl;
    while (ds < de && (mem[M_TMP2 + ds] <= 32 || mem[M_TMP2 + ds] == 34)) { ds += 1; }
    while (de > ds && (mem[M_TMP2 + de - 1] <= 32 || mem[M_TMP2 + de - 1] == 34)) { de -= 1; }
    let ndl = de - ds;
    if (ndl > 0) {
      let np = hdr_alloc(ndl);
      if (np > 0) {
        m_cpy(np, M_TMP2 + ds, ndl);
        mem[np + ndl] = 0;
        st[PM_FROM_NAME] = sp_mk(np, ndl);
      }
    }
  }
  return 0;
}

// ---------------- RFC 5322 Date -> ISO-8601 UTC Parser ----------------

func parse_month_3(off) {
  if (m_eq_ci_cd(off, 3, MO_JAN.off, 3)) { return 1; }
  if (m_eq_ci_cd(off, 3, MO_FEB.off, 3)) { return 2; }
  if (m_eq_ci_cd(off, 3, MO_MAR.off, 3)) { return 3; }
  if (m_eq_ci_cd(off, 3, MO_APR.off, 3)) { return 4; }
  if (m_eq_ci_cd(off, 3, MO_MAY.off, 3)) { return 5; }
  if (m_eq_ci_cd(off, 3, MO_JUN.off, 3)) { return 6; }
  if (m_eq_ci_cd(off, 3, MO_JUL.off, 3)) { return 7; }
  if (m_eq_ci_cd(off, 3, MO_AUG.off, 3)) { return 8; }
  if (m_eq_ci_cd(off, 3, MO_SEP.off, 3)) { return 9; }
  if (m_eq_ci_cd(off, 3, MO_OCT.off, 3)) { return 10; }
  if (m_eq_ci_cd(off, 3, MO_NOV.off, 3)) { return 11; }
  if (m_eq_ci_cd(off, 3, MO_DEC.off, 3)) { return 12; }
  return 0;
}

func days_in_month(y, m) {
  if (m == 2) {
    let leap = ((y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)) ? 1 : 0;
    return leap ? 29 : 28;
  }
  if (m == 4 || m == 6 || m == 9 || m == 11) { return 30; }
  return 31;
}

func put_2d(dst, v) {
  mem[dst] = 48 + ((v / 10) % 10);
  mem[dst + 1] = 48 + (v % 10);
  return dst + 2;
}

func put_4d(dst, v) {
  mem[dst] = 48 + ((v / 1000) % 10);
  mem[dst + 1] = 48 + ((v / 100) % 10);
  mem[dst + 2] = 48 + ((v / 10) % 10);
  mem[dst + 3] = 48 + (v % 10);
  return dst + 4;
}

func parse_rfc5322_tz(p, co) {
  if (p >= co) { return 0; }
  let tc = mem[MH_DATE_SCR + p];
  if ((tc == 43 || tc == 45) && p + 4 < co) {
    let sign = tc == 43 ? 1 : -1;
    let d0 = mem[MH_DATE_SCR + p + 1] - 48;
    let d1 = mem[MH_DATE_SCR + p + 2] - 48;
    let d2 = mem[MH_DATE_SCR + p + 3] - 48;
    let d3 = mem[MH_DATE_SCR + p + 4] - 48;
    if (d0 >= 0 && d0 <= 9 && d1 >= 0 && d1 <= 9 && d2 >= 0 && d2 <= 9 && d3 >= 0 && d3 <= 9) {
      let tzh = d0 * 10 + d1;
      let tzm = d2 * 10 + d3;
      if (tzh <= 23 && tzm <= 59) {
        return sign * (tzh * 60 + tzm);
      }
    }
    return 0;
  }
  if (is_ascii_alpha(tc)) {
    let tz_st = p;
    while (p < co && is_ascii_alpha(mem[MH_DATE_SCR + p])) { p += 1; }
    let tzl = p - tz_st;
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_GMT.off, 3) || m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_UTC.off, 3) || m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_UT.off, 2)) { return 0; }
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_EST.off, 3)) { return -300; }
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_EDT.off, 3)) { return -240; }
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_CST.off, 3)) { return -360; }
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_CDT.off, 3)) { return -300; }
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_MST.off, 3)) { return -420; }
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_MDT.off, 3)) { return -360; }
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_PST.off, 3)) { return -480; }
    if (m_eq_ci_cd(MH_DATE_SCR + tz_st, tzl, TZ_PDT.off, 3)) { return -420; }
  }
  return 0;
}

func civil_to_epoch(ymd, hms, off_min) {
  let year = (ymd >> 16) & 0xFFFF;
  let mon = (ymd >> 8) & 0xFF;
  let day = ymd & 0xFF;
  let hh = (hms >> 16) & 0xFF;
  let mm = (hms >> 8) & 0xFF;
  let ss = hms & 0xFF;
  let y = year;
  if (mon <= 2) { y -= 1; }
  let era = y / 400;
  let yoe = y - era * 400;
  let mp = mon > 2 ? (mon - 3) : (mon + 9);
  let doy = (153 * mp + 2) / 5 + day - 1;
  let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  let days = era * 146097 + doe - 719468;
  return days * 86400 + hh * 3600 + mm * 60 + ss - off_min * 60;
}

func epoch_to_iso_utc(epoch, dst) {
  if (epoch < 0) { return 0; }
  let z = (epoch / 86400) + 719468;
  let era = z / 146097;
  let doe = z - era * 146097;
  let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  let oy = yoe + era * 400;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let od = doy - (153 * mp + 2) / 5 + 1;
  let om = mp < 10 ? (mp + 3) : (mp - 9);
  if (om <= 2) { oy += 1; }
  let rem = epoch % 86400;
  let q = put_4d(dst, oy);
  mem[q] = 45; q += 1;
  q = put_2d(q, om);
  mem[q] = 45; q += 1;
  q = put_2d(q, od);
  mem[q] = 84; q += 1;
  q = put_2d(q, rem / 3600);
  mem[q] = 58; q += 1;
  q = put_2d(q, (rem % 3600) / 60);
  mem[q] = 58; q += 1;
  q = put_2d(q, rem % 60);
  mem[q] = 46; mem[q + 1] = 48; mem[q + 2] = 48; mem[q + 3] = 48; mem[q + 4] = 90;
  mem[q + 5] = 0;
  return 24;
}

// Parses RFC 5322 Date in mem[src..src+slen) -> ISO-8601 UTC YYYY-MM-DDTHH:MM:SS.000Z in mem[dst..+24).
// Returns 24 on success, 0 on parse failure.
func parse_rfc5322_date(src, slen, dst) {
  if (slen <= 0 || slen > 400) { return 0; }
  let ci = 0; let co = 0; let pdep = 0;
  while (ci < slen && co < 400) {
    let c = mem[src + ci];
    ci += 1;
    if (c == 40) { pdep += 1; continue; }
    if (c == 41) { if (pdep > 0) { pdep -= 1; } continue; }
    if (pdep > 0) { continue; }
    if (c == 9 || c == 13 || c == 10) { c = 32; }
    mem[MH_DATE_SCR + co] = c;
    co += 1;
  }
  let p = 0;
  while (p < co && mem[MH_DATE_SCR + p] == 32) { p += 1; }
  let k = p;
  while (k < co && k - p < 10) {
    if (mem[MH_DATE_SCR + k] == 44) { p = k + 1; break; }
    k += 1;
  }
  while (p < co && mem[MH_DATE_SCR + p] == 32) { p += 1; }

  let day = 0; let n = 0;
  while (p < co && mem[MH_DATE_SCR + p] >= 48 && mem[MH_DATE_SCR + p] <= 57 && n < 2) {
    day = day * 10 + (mem[MH_DATE_SCR + p] - 48);
    p += 1; n += 1;
  }
  if (n == 0 || day < 1 || day > 31) { return 0; }
  while (p < co && (mem[MH_DATE_SCR + p] == 32 || mem[MH_DATE_SCR + p] == 45)) { p += 1; }

  if (p + 3 > co) { return 0; }
  let mon = parse_month_3(MH_DATE_SCR + p);
  if (mon <= 0) { return 0; }
  p += 3;
  while (p < co && is_ascii_alpha(mem[MH_DATE_SCR + p])) { p += 1; }
  while (p < co && (mem[MH_DATE_SCR + p] == 32 || mem[MH_DATE_SCR + p] == 45)) { p += 1; }

  let year = 0; n = 0;
  while (p < co && mem[MH_DATE_SCR + p] >= 48 && mem[MH_DATE_SCR + p] <= 57 && n < 4) {
    year = year * 10 + (mem[MH_DATE_SCR + p] - 48);
    p += 1; n += 1;
  }
  if (n == 2) { year = year < 50 ? (2000 + year) : (1900 + year); }
  else if (n != 4) { return 0; }
  if (year < 1970 || year > 2999 || day > days_in_month(year, mon)) { return 0; }
  while (p < co && mem[MH_DATE_SCR + p] == 32) { p += 1; }

  let hh = 0; n = 0;
  while (p < co && mem[MH_DATE_SCR + p] >= 48 && mem[MH_DATE_SCR + p] <= 57 && n < 2) {
    hh = hh * 10 + (mem[MH_DATE_SCR + p] - 48);
    p += 1; n += 1;
  }
  if (n == 0 || hh > 23 || p >= co || mem[MH_DATE_SCR + p] != 58) { return 0; }
  p += 1;
  let mm = 0; n = 0;
  while (p < co && mem[MH_DATE_SCR + p] >= 48 && mem[MH_DATE_SCR + p] <= 57 && n < 2) {
    mm = mm * 10 + (mem[MH_DATE_SCR + p] - 48);
    p += 1; n += 1;
  }
  if (n == 0 || mm > 59) { return 0; }
  let ss = 0;
  if (p < co && mem[MH_DATE_SCR + p] == 58) {
    p += 1; n = 0;
    while (p < co && mem[MH_DATE_SCR + p] >= 48 && mem[MH_DATE_SCR + p] <= 57 && n < 2) {
      ss = ss * 10 + (mem[MH_DATE_SCR + p] - 48);
      p += 1; n += 1;
    }
    if (n == 0 || ss > 60) { return 0; }
    if (ss == 60) { ss = 59; }
  }
  while (p < co && mem[MH_DATE_SCR + p] == 32) { p += 1; }

  let off_min = parse_rfc5322_tz(p, co);
  let epoch = civil_to_epoch((year << 16) | (mon << 8) | day, (hh << 16) | (mm << 8) | ss, off_min);
  return epoch_to_iso_utc(epoch, dst);
}

// ---------------- List-Unsubscribe & Authentication-Results Parsers ----------------

// Extracts first https:// or mailto: URL from List-Unsubscribe header in mem[src..src+slen).
func parse_list_unsubscribe(src, slen) {
  if (st[PM_LIST_UNSUB] != 0 || slen <= 0) { return 0; }
  let i = 0;
  while (i < slen) {
    // Advance to next token (delimited by ',')
    let t_st = i;
    while (i < slen && mem[src + i] != 44) { i += 1; }
    let t_en = i;
    if (i < slen && mem[src + i] == 44) { i += 1; }
    while (t_st < t_en && mem[src + t_st] <= 32) { t_st += 1; }
    while (t_en > t_st && mem[src + t_en - 1] <= 32) { t_en -= 1; }
    if (t_st < t_en && mem[src + t_st] == 60) { t_st += 1; }
    if (t_en > t_st && mem[src + t_en - 1] == 62) { t_en -= 1; }
    while (t_st < t_en && mem[src + t_st] <= 32) { t_st += 1; }
    while (t_en > t_st && mem[src + t_en - 1] <= 32) { t_en -= 1; }
    let ulen = t_en - t_st;
    if (ulen <= 0 || ulen > 1024) { continue; }
    let is_https = (ulen > 8 && m_eq_ci_cd(src + t_st, 8, C_HTTPS_SCH.off, 8)) ? 1 : 0;
    let is_mailto = (ulen > 7 && m_eq_ci_cd(src + t_st, 7, C_MAILTO_SCH.off, 7)) ? 1 : 0;
    if (is_https || is_mailto) {
      let safe = 1;
      let k = 0;
      while (k < ulen) {
        let c = mem[src + t_st + k];
        if (c <= 32 || c == 127 || c == 60 || c == 62) { safe = 0; break; }
        k += 1;
      }
      if (safe) {
        let p = hdr_alloc(ulen);
        if (p > 0) {
          m_cpy(p, src + t_st, ulen);
          mem[p + ulen] = 0;
          st[PM_LIST_UNSUB] = sp_mk(p, ulen);
        }
        return 0;
      }
    }
  }
  return 0;
}

func extract_auth_mech(src, slen, k_sp, dst) {
  let k_off = sp_off(k_sp);
  let k_len = sp_len(k_sp);
  let i = 0;
  while (i + k_len < slen) {
    if (m_eq_ci_cd(src + i, k_len, k_off, k_len)) {
      if (i == 0 || mem[src + i - 1] == 32 || mem[src + i - 1] == 9 || mem[src + i - 1] == 59) {
        let v_st = i + k_len;
        let v_en = v_st;
        while (v_en < slen && is_ident_char(mem[src + v_en]) && (v_en - v_st) < 32) { v_en += 1; }
        let vl = v_en - v_st;
        if (vl > 0) {
          let k = 0;
          while (k < vl) { mem[dst + k] = to_lo(mem[src + v_st + k]); k += 1; }
          mem[dst + vl] = 0;
          return vl;
        }
      }
    }
    i += 1;
  }
  return 0;
}

func parse_auth_results(src, slen) {
  if (st[MS_AUTH_SPF_L] == 0) {
    st[MS_AUTH_SPF_L] = extract_auth_mech(src, slen, sp_mk(A_SPF.off, A_SPF.len), MH_AUTH_SPF);
  }
  if (st[MS_AUTH_DKIM_L] == 0) {
    st[MS_AUTH_DKIM_L] = extract_auth_mech(src, slen, sp_mk(A_DKIM.off, A_DKIM.len), MH_AUTH_DKIM);
  }
  if (st[MS_AUTH_DMARC_L] == 0) {
    st[MS_AUTH_DMARC_L] = extract_auth_mech(src, slen, sp_mk(A_DMARC.off, A_DMARC.len), MH_AUTH_DMARC);
  }
  return 0;
}

func finalize_auth_summary() {
  let p = MH_AUTH_OUT;
  let any = 0;
  if (st[MS_AUTH_SPF_L] > 0) {
    p = m_ap_cd(p, A_SPF.off, A_SPF.len);
    p = m_cpy(p, MH_AUTH_SPF, st[MS_AUTH_SPF_L]);
    any = 1;
  }
  if (st[MS_AUTH_DKIM_L] > 0) {
    if (any) { p = m_ap_cd(p, A_SEP.off, A_SEP.len); }
    p = m_ap_cd(p, A_DKIM.off, A_DKIM.len);
    p = m_cpy(p, MH_AUTH_DKIM, st[MS_AUTH_DKIM_L]);
    any = 1;
  }
  if (st[MS_AUTH_DMARC_L] > 0) {
    if (any) { p = m_ap_cd(p, A_SEP.off, A_SEP.len); }
    p = m_ap_cd(p, A_DMARC.off, A_DMARC.len);
    p = m_cpy(p, MH_AUTH_DMARC, st[MS_AUTH_DMARC_L]);
    any = 1;
  }
  let n = p - MH_AUTH_OUT;
  if (n > 0) {
    let hp = hdr_alloc(n);
    if (hp > 0) {
      m_cpy(hp, MH_AUTH_OUT, n);
      mem[hp + n] = 0;
      st[PM_AUTH_SUMMARY] = sp_mk(hp, n);
    }
  }
  return 0;
}

// ---------------- HTML Entity Decoder & UTF-8 Emitter ----------------

// Returns Unicode codepoint, -2 for invisible strip, -1 for unknown.
func decode_named_entity(off, nlen) {
  if (nlen < 2 || nlen > 8) { return -1; }
  // Core XML/HTML (case-insensitive for amp/lt/gt/quot/apos/nbsp)
  if (m_eq_ci_cd(off, nlen, E_AMP.off, E_AMP.len)) { return 38; }
  if (m_eq_ci_cd(off, nlen, E_LT.off, E_LT.len)) { return 60; }
  if (m_eq_ci_cd(off, nlen, E_GT.off, E_GT.len)) { return 62; }
  if (m_eq_ci_cd(off, nlen, E_QUOT.off, E_QUOT.len)) { return 34; }
  if (m_eq_ci_cd(off, nlen, E_APOS.off, E_APOS.len)) { return 39; }
  if (m_eq_ci_cd(off, nlen, E_NBSP.off, E_NBSP.len)) { return 32; }
  if (m_eq_ci_cd(off, nlen, E_COLON.off, E_COLON.len)) { return 58; }
  if (m_eq_ci_cd(off, nlen, E_TAB.off, E_TAB.len)) { return 9; }
  if (m_eq_ci_cd(off, nlen, E_NEWLINE.off, E_NEWLINE.len)) { return 10; }
  // Invisible formatting entities -> strip
  if (m_eq_ci_cd(off, nlen, E_SHY.off, E_SHY.len)) { return -2; }
  if (m_eq_ci_cd(off, nlen, E_ZWNJ.off, E_ZWNJ.len)) { return -2; }
  if (m_eq_ci_cd(off, nlen, E_ZWJ.off, E_ZWJ.len)) { return -2; }
  if (m_eq_ci_cd(off, nlen, E_LRM.off, E_LRM.len)) { return -2; }
  if (m_eq_ci_cd(off, nlen, E_RLM.off, E_RLM.len)) { return -2; }
  // Punctuation / symbols
  if (m_eq_cd(off, nlen, E_NDASH.off, E_NDASH.len)) { return 0x2013; }
  if (m_eq_cd(off, nlen, E_MDASH.off, E_MDASH.len)) { return 0x2014; }
  if (m_eq_cd(off, nlen, E_LSQUO.off, E_LSQUO.len)) { return 0x2018; }
  if (m_eq_cd(off, nlen, E_RSQUO.off, E_RSQUO.len)) { return 0x2019; }
  if (m_eq_cd(off, nlen, E_LDQUO.off, E_LDQUO.len)) { return 0x201C; }
  if (m_eq_cd(off, nlen, E_RDQUO.off, E_RDQUO.len)) { return 0x201D; }
  if (m_eq_cd(off, nlen, E_HELLIP.off, E_HELLIP.len)) { return 0x2026; }
  if (m_eq_ci_cd(off, nlen, E_COPY.off, E_COPY.len)) { return 0xA9; }
  if (m_eq_ci_cd(off, nlen, E_REG.off, E_REG.len)) { return 0xAE; }
  if (m_eq_ci_cd(off, nlen, E_TRADE.off, E_TRADE.len)) { return 0x2122; }
  if (m_eq_cd(off, nlen, E_BULL.off, E_BULL.len)) { return 0x2022; }
  if (m_eq_cd(off, nlen, E_MIDDOT.off, E_MIDDOT.len)) { return 0xB7; }
  if (m_eq_cd(off, nlen, E_EURO.off, E_EURO.len)) { return 0x20AC; }
  if (m_eq_cd(off, nlen, E_POUND.off, E_POUND.len)) { return 0xA3; }
  if (m_eq_cd(off, nlen, E_YEN.off, E_YEN.len)) { return 0xA5; }
  if (m_eq_cd(off, nlen, E_CENT.off, E_CENT.len)) { return 0xA2; }
  if (m_eq_cd(off, nlen, E_SECT.off, E_SECT.len)) { return 0xA7; }
  if (m_eq_cd(off, nlen, E_LAQUO.off, E_LAQUO.len)) { return 0xAB; }
  if (m_eq_cd(off, nlen, E_RAQUO.off, E_RAQUO.len)) { return 0xBB; }
  if (m_eq_cd(off, nlen, E_TIMES.off, E_TIMES.len)) { return 0xD7; }
  if (m_eq_cd(off, nlen, E_DIVIDE.off, E_DIVIDE.len)) { return 0xF7; }
  if (m_eq_cd(off, nlen, E_PLUSMN.off, E_PLUSMN.len)) { return 0xB1; }
  if (m_eq_cd(off, nlen, E_DEG.off, E_DEG.len)) { return 0xB0; }
  if (m_eq_cd(off, nlen, E_RARR.off, E_RARR.len)) { return 0x2192; }
  if (m_eq_cd(off, nlen, E_LARR.off, E_LARR.len)) { return 0x2190; }
  if (m_eq_cd(off, nlen, E_UARR.off, E_UARR.len)) { return 0x2191; }
  if (m_eq_cd(off, nlen, E_DARR.off, E_DARR.len)) { return 0x2193; }
  // Case-sensitive Vietnamese / Latin-1 accented letters
  if (m_eq_cd(off, nlen, E_AGRAVE.off, E_AGRAVE.len)) { return 0xE0; }
  if (m_eq_cd(off, nlen, E_AACUTE.off, E_AACUTE.len)) { return 0xE1; }
  if (m_eq_cd(off, nlen, E_ACIRC.off, E_ACIRC.len)) { return 0xE2; }
  if (m_eq_cd(off, nlen, E_ATILDE.off, E_ATILDE.len)) { return 0xE3; }
  if (m_eq_cd(off, nlen, E_AUML.off, E_AUML.len)) { return 0xE4; }
  if (m_eq_cd(off, nlen, E_ARING.off, E_ARING.len)) { return 0xE5; }
  if (m_eq_cd(off, nlen, E_U_AGRAVE.off, E_U_AGRAVE.len)) { return 0xC0; }
  if (m_eq_cd(off, nlen, E_U_AACUTE.off, E_U_AACUTE.len)) { return 0xC1; }
  if (m_eq_cd(off, nlen, E_U_ACIRC.off, E_U_ACIRC.len)) { return 0xC2; }
  if (m_eq_cd(off, nlen, E_U_ATILDE.off, E_U_ATILDE.len)) { return 0xC3; }
  if (m_eq_cd(off, nlen, E_U_AUML.off, E_U_AUML.len)) { return 0xC4; }
  if (m_eq_cd(off, nlen, E_U_ARING.off, E_U_ARING.len)) { return 0xC5; }
  if (m_eq_cd(off, nlen, E_EGRAVE.off, E_EGRAVE.len)) { return 0xE8; }
  if (m_eq_cd(off, nlen, E_EACUTE.off, E_EACUTE.len)) { return 0xE9; }
  if (m_eq_cd(off, nlen, E_ECIRC.off, E_ECIRC.len)) { return 0xEA; }
  if (m_eq_cd(off, nlen, E_EUML.off, E_EUML.len)) { return 0xEB; }
  if (m_eq_cd(off, nlen, E_U_EGRAVE.off, E_U_EGRAVE.len)) { return 0xC8; }
  if (m_eq_cd(off, nlen, E_U_EACUTE.off, E_U_EACUTE.len)) { return 0xC9; }
  if (m_eq_cd(off, nlen, E_U_ECIRC.off, E_U_ECIRC.len)) { return 0xCA; }
  if (m_eq_cd(off, nlen, E_U_EUML.off, E_U_EUML.len)) { return 0xCB; }
  if (m_eq_cd(off, nlen, E_IGRAVE.off, E_IGRAVE.len)) { return 0xEC; }
  if (m_eq_cd(off, nlen, E_IACUTE.off, E_IACUTE.len)) { return 0xED; }
  if (m_eq_cd(off, nlen, E_ICIRC.off, E_ICIRC.len)) { return 0xEE; }
  if (m_eq_cd(off, nlen, E_IUML.off, E_IUML.len)) { return 0xEF; }
  if (m_eq_cd(off, nlen, E_U_IGRAVE.off, E_U_IGRAVE.len)) { return 0xCC; }
  if (m_eq_cd(off, nlen, E_U_IACUTE.off, E_U_IACUTE.len)) { return 0xCD; }
  if (m_eq_cd(off, nlen, E_U_ICIRC.off, E_U_ICIRC.len)) { return 0xCE; }
  if (m_eq_cd(off, nlen, E_U_IUML.off, E_U_IUML.len)) { return 0xCF; }
  if (m_eq_cd(off, nlen, E_OGRAVE.off, E_OGRAVE.len)) { return 0xF2; }
  if (m_eq_cd(off, nlen, E_OACUTE.off, E_OACUTE.len)) { return 0xF3; }
  if (m_eq_cd(off, nlen, E_OCIRC.off, E_OCIRC.len)) { return 0xF4; }
  if (m_eq_cd(off, nlen, E_OTILDE.off, E_OTILDE.len)) { return 0xF5; }
  if (m_eq_cd(off, nlen, E_OUML.off, E_OUML.len)) { return 0xF6; }
  if (m_eq_cd(off, nlen, E_U_OGRAVE.off, E_U_OGRAVE.len)) { return 0xD2; }
  if (m_eq_cd(off, nlen, E_U_OACUTE.off, E_U_OACUTE.len)) { return 0xD3; }
  if (m_eq_cd(off, nlen, E_U_OCIRC.off, E_U_OCIRC.len)) { return 0xD4; }
  if (m_eq_cd(off, nlen, E_U_OTILDE.off, E_U_OTILDE.len)) { return 0xD5; }
  if (m_eq_cd(off, nlen, E_U_OUML.off, E_U_OUML.len)) { return 0xD6; }
  if (m_eq_cd(off, nlen, E_UGRAVE.off, E_UGRAVE.len)) { return 0xF9; }
  if (m_eq_cd(off, nlen, E_UACUTE.off, E_UACUTE.len)) { return 0xFA; }
  if (m_eq_cd(off, nlen, E_UCIRC.off, E_UCIRC.len)) { return 0xFB; }
  if (m_eq_cd(off, nlen, E_UUML.off, E_UUML.len)) { return 0xFC; }
  if (m_eq_cd(off, nlen, E_U_UGRAVE.off, E_U_UGRAVE.len)) { return 0xD9; }
  if (m_eq_cd(off, nlen, E_U_UACUTE.off, E_U_UACUTE.len)) { return 0xDA; }
  if (m_eq_cd(off, nlen, E_U_UCIRC.off, E_U_UCIRC.len)) { return 0xDB; }
  if (m_eq_cd(off, nlen, E_U_UUML.off, E_U_UUML.len)) { return 0xDC; }
  if (m_eq_cd(off, nlen, E_YACUTE.off, E_YACUTE.len)) { return 0xFD; }
  if (m_eq_cd(off, nlen, E_YUML.off, E_YUML.len)) { return 0xFF; }
  if (m_eq_cd(off, nlen, E_U_YACUTE.off, E_U_YACUTE.len)) { return 0xDD; }
  if (m_eq_cd(off, nlen, E_CCEDIL.off, E_CCEDIL.len)) { return 0xE7; }
  if (m_eq_cd(off, nlen, E_U_CCEDIL.off, E_U_CCEDIL.len)) { return 0xC7; }
  if (m_eq_cd(off, nlen, E_NTILDE.off, E_NTILDE.len)) { return 0xF1; }
  if (m_eq_cd(off, nlen, E_U_NTILDE.off, E_U_NTILDE.len)) { return 0xD1; }
  return -1;
}

// Decodes entity starting at mem[src + pos] (which must be '&').
// Returns packed (consumed_bytes << 32) | (codepoint_plus_2 & 0xFFFFFFFF):
//   cp_tag == 0 -> unknown (not decoded)
//   cp_tag == 1 -> decoded invisible/control (strip)
//   cp_tag >= 2 -> Unicode codepoint = cp_tag - 2
func decode_entity_at(src, pos, slen) {
  let j = pos + 1;
  let lim = pos + 16;
  if (lim > slen) { lim = slen; }
  let semi = -1;
  while (j < lim) {
    let c = mem[src + j];
    if (c == 59) { semi = j; break; }
    if (c == 38 || c == 60 || c == 62 || c <= 32) { break; }
    j += 1;
  }
  if (semi < 0 || semi <= pos + 1) { return 0; }
  let consumed = semi - pos + 1;
  let n_off = src + pos + 1;
  let n_len = semi - (pos + 1);
  if (mem[n_off] == 35) {
    // Numeric entity &#NNN; or &#xHHH;
    if (n_len < 2) { return 0; }
    let cp = 0;
    let valid = 0;
    if (mem[n_off + 1] == 120 || mem[n_off + 1] == 88) {
      let k = 2;
      while (k < n_len) {
        let hv = hex_val(mem[n_off + k]);
        if (hv < 0) { valid = 0; break; }
        if (cp <= 0x10FFFF) { cp = (cp << 4) | hv; }
        valid = 1;
        k += 1;
      }
    } else {
      let k = 1;
      while (k < n_len) {
        let ch = mem[n_off + k];
        if (ch < 48 || ch > 57) { valid = 0; break; }
        if (cp <= 0x10FFFF) { cp = cp * 10 + (ch - 48); }
        valid = 1;
        k += 1;
      }
    }
    if (!valid) { return 0; }
    return (consumed << 32) | ((cp + 2) & 0xFFFFFFFF);
  }
  let cp = decode_named_entity(n_off, n_len);
  if (cp == -1) { return 0; }
  if (cp == -2) { return (consumed << 32) | 1; }
  return (consumed << 32) | ((cp + 2) & 0xFFFFFFFF);
}

// RS #580 R2 (B4.3/N3): lenient numeric character reference at mem[src+pos] == '&' followed by '#'.
// Browsers (HTML5) decode `&#106avascript:` and `&#x6a` even WITHOUT the closing ';', so the sanitizer must too.
// Returns packed (consumed << 32) | (codepoint + 2), or 0 when mem[src+pos..] is not a numeric reference.
func decode_num_ref_lenient(src, pos, slen) {
  let j = pos + 2;
  if (j >= slen) { return 0; }
  let hex = 0;
  if (mem[src + j] == 120 || mem[src + j] == 88) { hex = 1; j += 1; }
  let ds = j;
  let cp = 0;
  while (j < slen && j - ds < 16) {
    let ch = mem[src + j];
    let dv = -1;
    if (hex == 1) { dv = hex_val(ch); }
    else if (ch >= 48 && ch <= 57) { dv = ch - 48; }
    if (dv < 0) { break; }
    if (cp <= 0x10FFFF) {
      if (hex == 1) { cp = (cp << 4) | dv; } else { cp = cp * 10 + dv; }
    }
    j += 1;
  }
  if (j == ds) { return 0; }
  if (j < slen && mem[src + j] == 59) { j += 1; }
  return ((j - pos) << 32) | ((cp + 2) & 0xFFFFFFFF);
}

// RS #580 R2 (N3): 1 when codepoint is a C0 control (except TAB/LF/FF/CR), NUL, DEL or C1 control.
func is_ctl_cp(cp) {
  if (cp == 9 || cp == 10 || cp == 12 || cp == 13) { return 0; }
  if (cp < 32 || cp == 127 || (cp >= 0x80 && cp <= 0x9F)) { return 1; }
  return 0;
}

// Emits a Unicode codepoint as UTF-8 into mem[dst+op..dst+dcap), filtering control & invisible chars.
func emit_utf8_clean(dst, op, dcap, cp) {
  if (cp == 9 || cp == 0xA0) {
    if (op < dcap) { mem[dst + op] = 32; op += 1; }
    return op;
  }
  if (cp == 10) {
    if (op < dcap) { mem[dst + op] = 10; op += 1; }
    return op;
  }
  // Drop C0/DEL/C1 controls, surrogates, >0x10FFFF, and invisible formatting chars
  if (cp < 32 || cp == 127 || (cp >= 0x80 && cp <= 0x9F) || (cp >= 0xD800 && cp <= 0xDFFF) || cp > 0x10FFFF) {
    return op;
  }
  if (cp == 0xAD || (cp >= 0x200B && cp <= 0x200F) || cp == 0xFEFF) {
    return op;
  }
  if (cp < 0x80) {
    if (op < dcap) { mem[dst + op] = cp; op += 1; }
  } else if (cp < 0x800) {
    if (op + 2 <= dcap) {
      mem[dst + op] = 0xC0 | (cp >> 6);
      mem[dst + op + 1] = 0x80 | (cp & 0x3F);
      op += 2;
    }
  } else if (cp < 0x10000) {
    if (op + 3 <= dcap) {
      mem[dst + op] = 0xE0 | (cp >> 12);
      mem[dst + op + 1] = 0x80 | ((cp >> 6) & 0x3F);
      mem[dst + op + 2] = 0x80 | (cp & 0x3F);
      op += 3;
    }
  } else {
    if (op + 4 <= dcap) {
      mem[dst + op] = 0xF0 | (cp >> 18);
      mem[dst + op + 1] = 0x80 | ((cp >> 12) & 0x3F);
      mem[dst + op + 2] = 0x80 | ((cp >> 6) & 0x3F);
      mem[dst + op + 3] = 0x80 | (cp & 0x3F);
      op += 4;
    }
  }
  return op;
}

// RS #580 R2 (B4.1): decodes HTML character references of an attribute VALUE in place, exactly once like a browser
// does, so the CSS sanitizer sees what the browser will see (`position&#58;fixed`, `expr&#101;ssion`, `behavior&#x3a;`).
// Output never grows (each reference is longer than its UTF-8 encoding). Returns the new length.
func decode_entities_inplace(off, len) {
  let r = 0;
  let w = 0;
  while (r < len) {
    let c = mem[off + r];
    if (c == 38 && r + 1 < len) {
      let dec = 0;
      if (mem[off + r + 1] == 35) { dec = decode_num_ref_lenient(off, r, len); }
      else { dec = decode_entity_at(off, r, len); }
      let consumed = (dec >> 32) & 0xFFFFFFFF;
      let tag = dec & 0xFFFFFFFF;
      if (consumed > 0) {
        if (tag >= 2) {
          w = emit_utf8_clean(off, w, r + consumed, tag - 2);
        }
        r += consumed;
        continue;
      }
    }
    mem[off + w] = c;
    w += 1;
    r += 1;
  }
  return w;
}

// ---------------- HTML Helpers (Quote-Aware Tag End, Hidden Style, Block/Void Tags) ----------------

// Finds closing '>' for tag starting at src+start_lt, respecting quoted attribute values.
// RS #589 B2: as in the HTML5 tokenizer, a quote opens a value only where a value starts (after `name =`); anywhere
// else (`width="10""`, `width=10">`, `nowrap'`, `href=a?q=">`) it is a plain character and must not swallow the mail.
// States: 0 tag name, 1 before attr name, 2 attr name, 3 before value, 4 unquoted value, 5 after attr name.
func find_tag_end(src, start_lt, slen) {
  let i = start_lt + 1;
  let lim = start_lt + (st[MS_TAG_WASTE] < TAG_WASTE_BUDGET ? TAG_SCAN_MAX : TAG_SCAN_TIGHT);
  if (lim > slen) { lim = slen; }
  let in_q = 0;
  let ts = 0;
  let first_gt = -1;
  while (i < lim) {
    let c = mem[src + i];
    if (in_q != 0) {
      if (c == in_q) { in_q = 0; ts = 1; }
      else if (c == 62 && first_gt < 0) { first_gt = i; }
    } else if (c == 62) {
      return i;
    } else if (c <= 32) {
      if (ts == 2) { ts = 5; }
      else if (ts == 0 || ts == 4) { ts = 1; }
    } else if (ts == 3) {
      if (c == 34 || c == 39) { in_q = c; } else { ts = 4; }
    } else if (ts != 4) {
      if (c == 47) { ts = 1; }
      else if (c == 61 && (ts == 2 || ts == 5)) { ts = 3; }
      else if (ts != 0) { ts = 2; }
    }
    i += 1;
  }
  // RS #580 R2 (B3): quote still open at EOF -> a browser drops the whole tail, so do the same (never leak the tail
  // of `<meta name='>' http-equiv=... a=">` as text). Only when the 16 KiB cap was hit first keep the lenient fallback.
  if (in_q != 0 && i >= slen) { return slen - 1; }
  if (first_gt >= 0) {
    st[MS_TAG_WASTE] = st[MS_TAG_WASTE] + (i - first_gt);
    return first_gt;
  }
  return i < slen ? i : (slen - 1);
}

// Tag name at src+i, followed by what really ends a name (`</styles` is not `</style`).
func is_tag_name_at(at, room, name_off, name_len) {
  if (name_len >= room) { return 0; }
  if (!m_eq_ci_cd(at, name_len, name_off, name_len)) { return 0; }
  let nx = mem[at + name_len];
  return (nx == 9 || nx == 10 || nx == 12 || nx == 13 || nx == 32 || nx == 47 || nx == 62) ? 1 : 0;
}

// RS #602: <style>/<script> content is raw text, as in a browser: nothing in it is markup except the real end tag.
// Returns the position of that end tag's `<`, or slen. For <script> a `</script>` inside `<!-- <script> ... -->` does
// not end the element (HTML5 script data escape states: 0 data, 1 escaped, 2 double escaped). One pass, linear.
func raw_text_end(src, from, slen, is_script) {
  let i = from;
  let esc = 0;
  while (i < slen) {
    let c = mem[src + i];
    if (c == 60 && i + 1 < slen) {
      if (mem[src + i + 1] == 47) {
        if (is_script) {
          if (is_tag_name_at(src + i + 2, slen - i - 2, T_SCRIPT.off, T_SCRIPT.len)) {
            if (esc != 2) { return i; }
            esc = 1;
          }
        } else if (is_tag_name_at(src + i + 2, slen - i - 2, T_STYLE.off, T_STYLE.len)) {
          return i;
        }
      } else if (is_script) {
        if (esc == 1 && is_tag_name_at(src + i + 1, slen - i - 1, T_SCRIPT.off, T_SCRIPT.len)) {
          esc = 2;
        } else if (esc == 0 && i + 3 < slen && mem[src + i + 1] == 33 && mem[src + i + 2] == 45 && mem[src + i + 3] == 45) {
          esc = 1;
          i += 2; // the same dashes may close it: `<!-->`
          continue;
        }
      }
    } else if (c == 45 && esc != 0 && i + 2 < slen && mem[src + i + 1] == 45 && mem[src + i + 2] == 62) {
      esc = 0;
      i += 3;
      continue;
    }
    i += 1;
  }
  return slen;
}

// Position just after the end tag that raw_text_end() found.
func after_end_tag(src, end_lt, slen) {
  if (end_lt >= slen) { return slen; }
  let te = find_tag_end(src, end_lt, slen);
  return te + 1;
}

func is_void_tag(off, tlen) {
  if (m_eq_ci_cd(off, tlen, T_BR.off, T_BR.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_HR.off, T_HR.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_IMG.off, T_IMG.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_META.off, T_META.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_LINK.off, T_LINK.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_INPUT.off, T_INPUT.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_COL.off, T_COL.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_AREA.off, T_AREA.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_BASE.off, T_BASE.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_EMBED.off, T_EMBED.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_PARAM.off, T_PARAM.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_SOURCE.off, T_SOURCE.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_TRACK.off, T_TRACK.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_WBR.off, T_WBR.len)) { return 1; }
  return 0;
}

// Returns: 0=inline, 1=single-newline block, 2=paragraph-break block
func block_tag_kind(off, tlen) {
  if (tlen == 1 && to_lo(mem[off]) == 112) { return 2; } // p
  if (tlen == 2 && to_lo(mem[off]) == 104 && mem[off + 1] >= 49 && mem[off + 1] <= 54) { return 2; } // h1..h6
  if (m_eq_ci_cd(off, tlen, T_BLOCKQUOTE.off, T_BLOCKQUOTE.len)) { return 2; }
  if (m_eq_ci_cd(off, tlen, T_BR.off, T_BR.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_HR.off, T_HR.len)) { return 2; }
  if (m_eq_ci_cd(off, tlen, T_DIV.off, T_DIV.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_TR.off, T_TR.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_TD.off, T_TD.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_TH.off, T_TH.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_LI.off, T_LI.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_SECTION.off, T_SECTION.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_ARTICLE.off, T_ARTICLE.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_HEADER.off, T_HEADER.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_FOOTER.off, T_FOOTER.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_TABLE.off, T_TABLE.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_UL.off, T_UL.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_OL.off, T_OL.len)) { return 1; }
  if (m_eq_ci_cd(off, tlen, T_PRE.off, T_PRE.len)) { return 1; }
  return 0;
}

// Checks if mem[off..en) has CSS property `prop` followed by `:` and value `val` (or "0" if val_len==0).
func css_has_prop_val(off, en, p_sp, v_sp) {
  let poff = sp_off(p_sp); let plen = sp_len(p_sp);
  let voff = sp_off(v_sp); let vlen = sp_len(v_sp);
  let i = off;
  while (i + plen < en) {
    if (m_eq_ci_cd(i, plen, poff, plen)) {
      if (i == off || !is_ident_char(mem[i - 1])) {
        let k = i + plen;
        while (k < en && (mem[k] == 32 || mem[k] == 9 || mem[k] == 10 || mem[k] == 13)) { k += 1; }
        if (k < en && mem[k] == 58) {
          k += 1;
          while (k < en && (mem[k] == 32 || mem[k] == 9 || mem[k] == 10 || mem[k] == 13)) { k += 1; }
          if (vlen == 0) {
            // Check exact zero (0, 0px, 0em, 0%, 0; — NOT 0.5 or 01)
            if (k < en && mem[k] == 48) {
              let nxt = (k + 1 < en) ? mem[k + 1] : 0;
              if (nxt != 46 && !(nxt >= 48 && nxt <= 57)) { return 1; }
            }
          } else if (k + vlen <= en && m_eq_ci_cd(k, vlen, voff, vlen)) {
            let nxt = (k + vlen < en) ? mem[k + vlen] : 0;
            if (!is_ident_char(nxt)) { return 1; }
          }
        }
      }
    }
    i += 1;
  }
  return 0;
}

// Detects hidden preheader inline styles: display:none, mso-hide:all, visibility:hidden, opacity:0, max-height:0, font-size:0
func is_hidden_tag_attrs(off, en) {
  if (en <= off) { return 0; }
  if (css_has_prop_val(off, en, sp_mk(C_DISPLAY.off, C_DISPLAY.len), sp_mk(C_NONE.off, C_NONE.len))) { return 1; }
  if (css_has_prop_val(off, en, sp_mk(C_MSO_HIDE.off, C_MSO_HIDE.len), sp_mk(C_ALL.off, C_ALL.len))) { return 1; }
  if (css_has_prop_val(off, en, sp_mk(C_VISIBILITY.off, C_VISIBILITY.len), sp_mk(C_HIDDEN.off, C_HIDDEN.len))) { return 1; }
  if (css_has_prop_val(off, en, sp_mk(C_OPACITY.off, C_OPACITY.len), 0)) { return 1; }
  if (css_has_prop_val(off, en, sp_mk(C_MAX_HEIGHT.off, C_MAX_HEIGHT.len), 0)) { return 1; }
  if (css_has_prop_val(off, en, sp_mk(C_FONT_SIZE.off, C_FONT_SIZE.len), 0)) { return 1; }
  return 0;
}

// Normalizes extracted plain text in-place: trims each line, collapses horizontal spaces,
// limits consecutive newlines to at most 2, trims leading/trailing newlines.
func normalize_clean_text_inplace(dst, len) {
  let i = 0;
  let op = 0;
  let nl_run = 0;
  let started = 0;
  while (i < len) {
    // Extract one line [l_st .. l_en)
    let l_st = i;
    while (i < len && mem[dst + i] != 10) { i += 1; }
    let l_en = i;
    if (i < len && mem[dst + i] == 10) { i += 1; }

    // Trim leading/trailing spaces on this line
    while (l_st < l_en && (mem[dst + l_st] == 32 || mem[dst + l_st] == 9 || mem[dst + l_st] == 13)) { l_st += 1; }
    while (l_en > l_st && (mem[dst + l_en - 1] == 32 || mem[dst + l_en - 1] == 9 || mem[dst + l_en - 1] == 13)) { l_en -= 1; }

    if (l_st >= l_en) {
      if (started) { nl_run += 1; }
      continue;
    }

    // Emit pending newline separator (1 newline between adjacent lines, max 2 for paragraph gap)
    if (started) {
      let emit_nl = nl_run >= 1 ? 2 : 1;
      let k = 0;
      while (k < emit_nl) { mem[dst + op] = 10; op += 1; k += 1; }
    }
    started = 1;
    nl_run = 0;

    // Copy line collapsing horizontal whitespace runs to a single space
    let prev_sp = 0;
    let p = l_st;
    while (p < l_en) {
      let c = mem[dst + p];
      if (c == 32 || c == 9 || c == 13) {
        if (!prev_sp) { mem[dst + op] = 32; op += 1; prev_sp = 1; }
      } else {
        mem[dst + op] = c; op += 1; prev_sp = 0;
      }
      p += 1;
    }
  }
  return op;
}

// RS #589 B3: as in a browser, `<` opens markup only before a letter, `/`, `!` or `?`; in `gia < 500k` it is plain text.
func lt_opens_markup(src, i, slen) {
  if (i + 1 >= slen) { return 0; }
  let nx = mem[src + i + 1];
  return (is_ascii_alpha(nx) || nx == 47 || nx == 33 || nx == 63) ? 1 : 0;
}

// RS #580 Upgraded html_to_clean_text:
// - Removes <head>, <title>, <style>, <script>, <xml>, <noscript>, HTML/MSO comments, hidden preheaders
// - Quote-aware tag parsing (no `">` leak)
// - Full named + numeric (decimal/hex) HTML entity decoding to UTF-8 + control char filtering (no `&#x8;`)
// - Block-tag newlines + whitespace normalization (max 2 consecutive newlines, trimmed lines)
func html_to_clean_text(src, slen, dst, dcap) {
  let i = 0;
  let op = 0;
  let sk_head = 0;
  let sk_title = 0;
  let sk_xml = 0;
  let sk_noscript = 0;
  let hid_dep = 0;
  st[MS_TAG_WASTE] = 0;

  while (i < slen && op < dcap) {
    let c = mem[src + i];
    if (c == 60 && lt_opens_markup(src, i, slen)) {
      // HTML / MSO comment: <!-- ... -->
      if (i + 3 < slen && mem[src + i + 1] == 33 && mem[src + i + 2] == 45 && mem[src + i + 3] == 45) {
        let j = i + 4;
        let found_end = 0;
        while (j + 2 < slen) {
          // RS #589: HTML5 also ends a comment at `--!>`
          if (j + 3 < slen && mem[src + j] == 45 && mem[src + j + 1] == 45 && mem[src + j + 2] == 33 && mem[src + j + 3] == 62) {
            i = j + 4; found_end = 1; break;
          }
          if (mem[src + j] == 45 && mem[src + j + 1] == 45 && mem[src + j + 2] == 62) {
            i = j + 3;
            found_end = 1;
            break;
          }
          j += 1;
        }
        if (!found_end) { i = slen; }
        continue;
      }
      // Declaration <! ... > or PI <? ... >
      if (i + 1 < slen && (mem[src + i + 1] == 33 || mem[src + i + 1] == 63)) {
        let te = find_tag_end(src, i, slen);
        i = te + 1;
        continue;
      }

      let te = find_tag_end(src, i, slen);
      let is_close = (i + 1 < te && mem[src + i + 1] == 47) ? 1 : 0;
      let t_st = i + 1 + is_close;
      while (t_st < te && mem[src + t_st] <= 32) { t_st += 1; }
      let t_en = t_st;
      while (t_en < te && (is_ascii_alnum(mem[src + t_en]) || mem[src + t_en] == 58 || mem[src + t_en] == 45)) { t_en += 1; }
      let tlen = t_en - t_st;

      // Check self-closing `/>`
      let sc_p = te - 1;
      while (sc_p > t_en && mem[src + sc_p] <= 32) { sc_p -= 1; }
      let is_sc = (!is_close && sc_p >= t_en && mem[src + sc_p] == 47) ? 1 : 0;

      // Update skip-tag depth counters (handles nested <title>/<style> inside <head>!)
      if (m_eq_ci_cd(src + t_st, tlen, T_HEAD.off, T_HEAD.len)) {
        if (is_close) { if (sk_head > 0) { sk_head -= 1; } }
        else if (!is_sc) { sk_head += 1; }
      } else if (m_eq_ci_cd(src + t_st, tlen, T_TITLE.off, T_TITLE.len)) {
        if (is_close) { if (sk_title > 0) { sk_title -= 1; } }
        else if (!is_sc) { sk_title += 1; }
      } else if (m_eq_ci_cd(src + t_st, tlen, T_STYLE.off, T_STYLE.len) || m_eq_ci_cd(src + t_st, tlen, T_SCRIPT.off, T_SCRIPT.len)) {
        if (!is_close && !is_sc) {
          let is_script = m_eq_ci_cd(src + t_st, tlen, T_SCRIPT.off, T_SCRIPT.len);
          i = after_end_tag(src, raw_text_end(src, te + 1, slen, is_script), slen);
          continue;
        }
      } else if (m_eq_ci_cd(src + t_st, tlen, T_XML.off, T_XML.len)) {
        if (is_close) { if (sk_xml > 0) { sk_xml -= 1; } }
        else if (!is_sc) { sk_xml += 1; }
      } else if (m_eq_ci_cd(src + t_st, tlen, T_NOSCRIPT.off, T_NOSCRIPT.len)) {
        if (is_close) { if (sk_noscript > 0) { sk_noscript -= 1; } }
        else if (!is_sc) { sk_noscript += 1; }
      } else if (sk_head + sk_title + sk_xml + sk_noscript == 0) {
        let is_void = (is_sc || is_void_tag(src + t_st, tlen)) ? 1 : 0;
        if (hid_dep > 0) {
          if (is_close) { hid_dep -= 1; }
          else if (!is_void) { hid_dep += 1; }
        } else {
          if (!is_close && !is_void && is_hidden_tag_attrs(src + t_en, src + te)) {
            hid_dep = 1;
          } else {
            let bk = block_tag_kind(src + t_st, tlen);
            if (bk == 1) {
              if (m_eq_ci_cd(src + t_st, tlen, T_BR.off, T_BR.len)) {
                if (op < dcap) { mem[dst + op] = 10; op += 1; }
              } else if (op > 0 && mem[dst + op - 1] != 10) {
                if (op < dcap) { mem[dst + op] = 10; op += 1; }
              }
            } else if (bk == 2) {
              if (op > 0 && mem[dst + op - 1] != 10) {
                if (op < dcap) { mem[dst + op] = 10; op += 1; }
              }
              if (is_close || m_eq_ci_cd(src + t_st, tlen, T_HR.off, T_HR.len)) {
                if (op > 0 && op < dcap) { mem[dst + op] = 10; op += 1; }
              }
            }
          }
        }
      }
      i = te + 1;
      continue;
    }

    if (sk_head + sk_title + sk_xml + sk_noscript > 0 || hid_dep > 0) {
      i += 1;
      continue;
    }

    // HTML entity decoding
    if (c == 38) {
      let dec = decode_entity_at(src, i, slen);
      let consumed = (dec >> 32) & 0xFFFFFFFF;
      let tag = dec & 0xFFFFFFFF;
      if (consumed > 0) {
        if (tag >= 2) {
          op = emit_utf8_clean(dst, op, dcap, tag - 2);
        }
        i += consumed;
        continue;
      }
    }

    // Raw HTML whitespace -> single space (newlines come strictly from block tags!)
    if (c == 13 || c == 10 || c == 9 || c == 32) {
      if (op < dcap) { mem[dst + op] = 32; op += 1; }
      i += 1;
      continue;
    }
    // Filter raw C0 / DEL control characters
    if (c < 32 || c == 127) { i += 1; continue; }
    // Filter UTF-8 C1 controls (0xC2 0x80..0x9F), NBSP (0xC2 0xA0 -> space), soft hyphen (0xC2 0xAD)
    if (c == 0xC2 && i + 1 < slen) {
      let b1 = mem[src + i + 1];
      if (b1 >= 0x80 && b1 <= 0x9F) { i += 2; continue; }
      if (b1 == 0xA0) { if (op < dcap) { mem[dst + op] = 32; op += 1; } i += 2; continue; }
      if (b1 == 0xAD) { i += 2; continue; }
    }
    // Filter UTF-8 ZWSP/ZWNJ/ZWJ/LRM/RLM (0xE2 0x80 0x8B..0x8F) and BOM (0xEF 0xBB 0xBF)
    if (c == 0xE2 && i + 2 < slen && mem[src + i + 1] == 0x80 && mem[src + i + 2] >= 0x8B && mem[src + i + 2] <= 0x8F) {
      i += 3;
      continue;
    }
    if (c == 0xEF && i + 2 < slen && mem[src + i + 1] == 0xBB && mem[src + i + 2] == 0xBF) {
      i += 3;
      continue;
    }
    mem[dst + op] = c;
    op += 1;
    i += 1;
  }

  return normalize_clean_text_inplace(dst, op);
}

// ---------------- Pure-Rul HTML & CSS Sanitizer (Zero-XSS) ----------------

// Decodes HTML entities and strips all whitespace/control chars into MH_URL_NORM (lowercased).
// Returns normalized length.
func normalize_url_for_check(off, ulen, max_out) {
  let i = 0;
  let op = 0;
  while (i < ulen && op < max_out) {
    let c = mem[off + i];
    if (c == 38) {
      // RS #580 R2 (B4.3): numeric references decode even without the closing ';' (&#106avascript:, &#x6a).
      let dec = 0;
      if (i + 1 < ulen && mem[off + i + 1] == 35) { dec = decode_num_ref_lenient(off, i, ulen); }
      else { dec = decode_entity_at(off, i, ulen); }
      let consumed = (dec >> 32) & 0xFFFFFFFF;
      let tag = dec & 0xFFFFFFFF;
      if (consumed > 0) {
        if (tag >= 2) {
          let cp = tag - 2;
          if (cp > 32 && cp < 127) { mem[MH_URL_NORM + op] = to_lo(cp); op += 1; }
        }
        i += consumed;
        continue;
      }
    }
    if (c > 32 && c != 127) {
      mem[MH_URL_NORM + op] = to_lo(c);
      op += 1;
    }
    i += 1;
  }
  mem[MH_URL_NORM + op] = 0;
  return op;
}

func is_dangerous_norm_url(nlen) {
  if (nlen >= C_JS_SCH.len && m_eq_cd(MH_URL_NORM, C_JS_SCH.len, C_JS_SCH.off, C_JS_SCH.len)) { return 1; }
  if (nlen >= C_VBS_SCH.len && m_eq_cd(MH_URL_NORM, C_VBS_SCH.len, C_VBS_SCH.off, C_VBS_SCH.len)) { return 1; }
  if (nlen >= C_DATA_HTML.len && m_eq_cd(MH_URL_NORM, C_DATA_HTML.len, C_DATA_HTML.off, C_DATA_HTML.len)) { return 1; }
  if (nlen >= C_DATA_SVG.len && m_eq_cd(MH_URL_NORM, C_DATA_SVG.len, C_DATA_SVG.off, C_DATA_SVG.len)) { return 1; }
  if (nlen >= C_DATA_JS.len && m_eq_cd(MH_URL_NORM, C_DATA_JS.len, C_DATA_JS.off, C_DATA_JS.len)) { return 1; }
  if (nlen >= C_DATA_XHTML.len && m_eq_cd(MH_URL_NORM, C_DATA_XHTML.len, C_DATA_XHTML.off, C_DATA_XHTML.len)) { return 1; }
  return 0;
}

func is_remote_http_norm_url(nlen) {
  if (nlen >= C_HTTP_SCH.len && m_eq_cd(MH_URL_NORM, C_HTTP_SCH.len, C_HTTP_SCH.off, C_HTTP_SCH.len)) { return 1; }
  if (nlen >= C_HTTPS_SCH.len && m_eq_cd(MH_URL_NORM, C_HTTPS_SCH.len, C_HTTPS_SCH.off, C_HTTPS_SCH.len)) { return 1; }
  return 0;
}

func is_dangerous_url(off, ulen) {
  let nl = normalize_url_for_check(off, ulen, 512);
  return is_dangerous_norm_url(nl);
}

// RS #589: blank every `<` that could open a tag (`<a`, `</`, `<!`, `<?`) in <style> block output, so the CSS stays inert
// even where a parser reads <style> content as markup. Same length; `<= 600px` media ranges are untouched.
// A CDO `<!--` is blanked whole: a leftover `!--` is no longer a CDO and would swallow the first CSS rule.
func neutralize_css_lt(off, n) {
  let i = 0;
  while (i + 1 < n) {
    if (mem[off + i] == 60) {
      let nx = mem[off + i + 1];
      if (nx == 33 && i + 3 < n && mem[off + i + 2] == 45 && mem[off + i + 3] == 45) {
        mem[off + i] = 32; mem[off + i + 1] = 32; mem[off + i + 2] = 32; mem[off + i + 3] = 32;
      } else if (is_ascii_alpha(nx) || nx == 47 || nx == 33 || nx == 63) { mem[off + i] = 32; }
    }
    i += 1;
  }
  return 0;
}

// Sanitizes CSS (used for both <style>...</style> and style="..." attributes).
// Strips comments /*...*/, @import, position:fixed|absolute, expression(...), behavior:, -moz-binding:,
// and dangerous url(javascript:|vbscript:|data:text/html|data:image/svg+xml).
// Sets st[MS_SAN_RICH]=1 on background/border-radius/linear-gradient and st[MS_SAN_REMOTE]=1 on url(http(s)://...).
func sanitize_css_mem(src, slen, dst, dcap) {
  // Pre-pass (RS #580 R2 B4.2): strip CSS comments /* ... */ AND decode CSS backslash escapes in place in
  // mem[src..src+slen) so obfuscation like `pos/*x*/ition`, `pos\69tion: fixed`, `\40import`, `expr\65ssion(` and
  // `url(javascript\3a ...)` is completely defeated. Only printable ASCII escapes are decoded; escapes of `\`, `<`,
  // `>`, controls and non-ASCII stay verbatim (they are inert and must never be able to close <style> or re-escape).
  // Every transformation shrinks the text, so the pass repeats (max 4) until stable (`\2f*` -> `/*` nesting).
  let rounds = 0;
  while (rounds < 4) {
    let ri = 0;
    let wi = 0;
    while (ri < slen) {
      let c0 = mem[src + ri];
      if (c0 == 47 && ri + 1 < slen && mem[src + ri + 1] == 42) {
        ri += 2;
        while (ri + 1 < slen && !(mem[src + ri] == 42 && mem[src + ri + 1] == 47)) { ri += 1; }
        if (ri + 1 < slen) { ri += 2; } else { ri = slen; }
        continue;
      }
      if (c0 == 92) {
        let es = ri;
        ri += 1;
        if (ri >= slen) { break; }
        let e = mem[src + ri];
        let cp = -1;
        if (hex_val(e) >= 0) {
          cp = 0;
          let nd = 0;
          while (ri < slen && nd < 6 && hex_val(mem[src + ri]) >= 0) {
            cp = (cp << 4) | hex_val(mem[src + ri]);
            ri += 1;
            nd += 1;
          }
          if (ri < slen) {
            let ws = mem[src + ri];
            if (ws == 13 && ri + 1 < slen && mem[src + ri + 1] == 10) { ri += 2; }
            else if (ws == 32 || ws == 9 || ws == 10 || ws == 13 || ws == 12) { ri += 1; }
          }
        } else if (e >= 32 && e < 127) {
          cp = e;
          ri += 1;
        } else {
          // `\` + newline/control/non-ASCII: keep the 2 bytes verbatim
          cp = -1;
          ri += 1;
        }
        if (cp >= 32 && cp < 127 && cp != 92 && cp != 60 && cp != 62) {
          mem[src + wi] = cp;
          wi += 1;
        } else {
          let q = es;
          while (q < ri) { mem[src + wi] = mem[src + q]; wi += 1; q += 1; }
        }
        continue;
      }
      mem[src + wi] = c0;
      wi += 1;
      ri += 1;
    }
    if (wi >= slen) { break; }
    slen = wi;
    rounds += 1;
  }

  let i = 0;
  let op = 0;
  while (i < slen && op < dcap) {
    let c = mem[src + i];

    // @import ... ;
    if (c == 64 && i + C_IMPORT.len <= slen && m_eq_ci_cd(src + i, C_IMPORT.len, C_IMPORT.off, C_IMPORT.len)) {
      i += C_IMPORT.len;
      while (i < slen && mem[src + i] != 59 && mem[src + i] != 10 && mem[src + i] != 125) { i += 1; }
      if (i < slen && mem[src + i] == 59) { i += 1; }
      continue;
    }

    // Check rich CSS markers (background, border-radius, linear-gradient)
    if ((c == 98 || c == 66) && (i == 0 || !is_ident_char(mem[src + i - 1]))) {
      if (i + C_BACKGROUND.len <= slen && m_eq_ci_cd(src + i, C_BACKGROUND.len, C_BACKGROUND.off, C_BACKGROUND.len)) {
        st[MS_SAN_RICH] = 1;
      } else if (i + C_BORDER_RAD.len <= slen && m_eq_ci_cd(src + i, C_BORDER_RAD.len, C_BORDER_RAD.off, C_BORDER_RAD.len)) {
        st[MS_SAN_RICH] = 1;
      } else if (i + C_BEHAVIOR.len <= slen && m_eq_ci_cd(src + i, C_BEHAVIOR.len, C_BEHAVIOR.off, C_BEHAVIOR.len)) {
        let k = i + C_BEHAVIOR.len;
        while (k < slen && mem[src + k] <= 32) { k += 1; }
        if (k < slen && mem[src + k] == 58) {
          while (k < slen && mem[src + k] != 59 && mem[src + k] != 125) { k += 1; }
          if (k < slen && mem[src + k] == 59) { k += 1; }
          i = k;
          continue;
        }
      }
    }

    if ((c == 108 || c == 76) && (i == 0 || !is_ident_char(mem[src + i - 1]))) {
      if (i + C_LIN_GRAD.len <= slen && m_eq_ci_cd(src + i, C_LIN_GRAD.len, C_LIN_GRAD.off, C_LIN_GRAD.len)) {
        st[MS_SAN_RICH] = 1;
      }
    }

    // -moz-binding:
    if (c == 45 && i + C_MOZ_BIND.len <= slen && m_eq_ci_cd(src + i, C_MOZ_BIND.len, C_MOZ_BIND.off, C_MOZ_BIND.len)) {
      let k = i + C_MOZ_BIND.len;
      while (k < slen && mem[src + k] <= 32) { k += 1; }
      if (k < slen && mem[src + k] == 58) {
        while (k < slen && mem[src + k] != 59 && mem[src + k] != 125) { k += 1; }
        if (k < slen && mem[src + k] == 59) { k += 1; }
        i = k;
        continue;
      }
    }

    // position: fixed | absolute -> strip declaration
    if ((c == 112 || c == 80) && (i == 0 || !is_ident_char(mem[src + i - 1])) && i + C_POSITION.len < slen && m_eq_ci_cd(src + i, C_POSITION.len, C_POSITION.off, C_POSITION.len)) {
      let k = i + C_POSITION.len;
      while (k < slen && mem[src + k] <= 32) { k += 1; }
      if (k < slen && mem[src + k] == 58) {
        k += 1;
        while (k < slen && mem[src + k] <= 32) { k += 1; }
        let bad_pos = 0;
        if (k + C_FIXED.len <= slen && m_eq_ci_cd(src + k, C_FIXED.len, C_FIXED.off, C_FIXED.len)) {
          let nx = (k + C_FIXED.len < slen) ? mem[src + k + C_FIXED.len] : 0;
          if (!is_ident_char(nx)) { bad_pos = 1; }
        } else if (k + C_ABSOLUTE.len <= slen && m_eq_ci_cd(src + k, C_ABSOLUTE.len, C_ABSOLUTE.off, C_ABSOLUTE.len)) {
          let nx = (k + C_ABSOLUTE.len < slen) ? mem[src + k + C_ABSOLUTE.len] : 0;
          if (!is_ident_char(nx)) { bad_pos = 1; }
        }
        if (bad_pos) {
          while (k < slen && mem[src + k] != 59 && mem[src + k] != 125) { k += 1; }
          if (k < slen && mem[src + k] == 59) { k += 1; }
          i = k;
          continue;
        }
      }
    }

    // expression(...) -> replace with `none`
    if ((c == 101 || c == 69) && (i == 0 || !is_ident_char(mem[src + i - 1])) && i + C_EXPRESSION.len < slen && m_eq_ci_cd(src + i, C_EXPRESSION.len, C_EXPRESSION.off, C_EXPRESSION.len)) {
      let k = i + C_EXPRESSION.len;
      while (k < slen && mem[src + k] <= 32) { k += 1; }
      if (k < slen && mem[src + k] == 40) {
        let pdep = 1;
        k += 1;
        while (k < slen && pdep > 0) {
          if (mem[src + k] == 40) { pdep += 1; }
          else if (mem[src + k] == 41) { pdep -= 1; }
          k += 1;
        }
        if (op + 4 <= dcap) { op = m_ap_cd(dst + op, C_NONE.off, C_NONE.len) - dst; }
        i = k;
        continue;
      }
    }

    // url(...) -> check dangerous scheme & remote image detection
    if ((c == 117 || c == 85) && (i == 0 || !is_ident_char(mem[src + i - 1])) && i + 4 <= slen && m_eq_ci_cd(src + i, 3, C_URL.off, 3)) {
      let k = i + 3;
      while (k < slen && mem[src + k] <= 32) { k += 1; }
      if (k < slen && mem[src + k] == 40) {
        // RS #602: the scheme is a prefix, so check it first; looking for `)` from every `url(` is quadratic on
        // unclosed `url(url(url(`. The end is only needed to remove a dangerous URL, and then `i` jumps past it.
        let a_st = k + 1;
        while (a_st < slen && (mem[src + a_st] <= 32 || mem[src + a_st] == 34 || mem[src + a_st] == 39)) { a_st += 1; }
        let nl = normalize_url_for_check(src + a_st, slen - a_st, URL_SCHEME_CHARS);
        if (is_dangerous_norm_url(nl)) {
          let q = 0;
          let u_en = k + 1;
          let u_dep = 0;
          while (u_en < slen) {
            let uc = mem[src + u_en];
            if (q != 0) {
              if (uc == q) { q = 0; }
            } else {
              if (uc == 34 || uc == 39) { q = uc; }
              else if (uc == 40) { u_dep += 1; }
              else if (uc == 41) {
                // RS #580 R2 (B4.2): nested parens inside url(...) (`url(javascript:alert(2))`) must be balanced
                if (u_dep == 0) { break; }
                u_dep -= 1;
              }
            }
            u_en += 1;
          }
          if (op + 4 <= dcap) { op = m_ap_cd(dst + op, C_NONE.off, C_NONE.len) - dst; }
          i = (u_en < slen && mem[src + u_en] == 41) ? (u_en + 1) : u_en;
          continue;
        }
        if (is_remote_http_norm_url(nl)) {
          st[MS_SAN_REMOTE] = 1;
        }
      }
    }

    mem[dst + op] = c;
    op += 1;
    i += 1;
  }
  return op;
}

func is_url_attr(off, alen) {
  if (m_eq_ci_cd(off, alen, C_HREF.off, C_HREF.len)) { return 1; }
  if (m_eq_ci_cd(off, alen, C_SRC.off, C_SRC.len)) { return 1; }
  if (m_eq_ci_cd(off, alen, C_SRCSET.off, C_SRCSET.len)) { return 1; }
  if (m_eq_ci_cd(off, alen, C_ACTION.off, C_ACTION.len)) { return 1; }
  if (m_eq_ci_cd(off, alen, C_BACKGROUND.off, C_BACKGROUND.len)) { return 1; }
  if (m_eq_ci_cd(off, alen, C_POSTER.off, C_POSTER.len)) { return 1; }
  if (m_eq_ci_cd(off, alen, C_DATA.off, C_DATA.len)) { return 1; }
  if (m_eq_ci_cd(off, alen, C_CITE.off, C_CITE.len)) { return 1; }
  return 0;
}

// Sanitizes tag attributes in mem[a_st..a_en) and appends them to mem[dst+op..dst+dcap).
// Returns updated op.
func has_markup_char(off, n) {
  let i = 0;
  while (i < n) {
    let c = mem[off + i];
    if (c == 34 || c == 39 || c == 60 || c == 62 || c == 96) { return 1; }
    i += 1;
  }
  return 0;
}

func sanitize_tag_attrs(a_sp, dst, op, dcap_img) {
  let a_st = sp_off(a_sp);
  let a_lim = a_st + sp_len(a_sp);
  let is_img = dcap_img & 1;
  let dcap = dcap_img >> 1;
  let p = a_st;
  while (p < a_lim) {
    while (p < a_lim && mem[p] <= 32) { p += 1; }
    if (p >= a_lim) { break; }
    let an_st = p;
    while (p < a_lim && mem[p] > 32 && mem[p] != 61 && mem[p] != 47) { p += 1; }
    let an_len = p - an_st;
    if (an_len == 0) { p += 1; continue; }

    while (p < a_lim && mem[p] <= 32) { p += 1; }
    let has_val = 0;
    let av_st = 0;
    let av_len = 0;
    if (p < a_lim && mem[p] == 61) {
      has_val = 1;
      p += 1;
      while (p < a_lim && mem[p] <= 32) { p += 1; }
      if (p < a_lim && (mem[p] == 34 || mem[p] == 39)) {
        let q = mem[p];
        p += 1;
        av_st = p;
        while (p < a_lim && mem[p] != q) { p += 1; }
        av_len = p - av_st;
        if (p < a_lim && mem[p] == q) { p += 1; }
      } else {
        av_st = p;
        while (p < a_lim && mem[p] > 32) { p += 1; }
        av_len = p - av_st;
      }
    }

    // RS #589: browsers read `"` `'` `<` in a name as plain characters (and end the tag at `>`), so echoing such a name
    // would put markup in the output that was never checked. Drop the attribute.
    if (has_markup_char(an_st, an_len)) {
      continue;
    }
    // 1. Strip ALL on* event handlers (any casing/spacing)
    if (an_len >= 3 && to_lo(mem[an_st]) == 111 && to_lo(mem[an_st + 1]) == 110) {
      continue;
    }
    // 2. Strip srcdoc, formaction, xlink:href
    if (m_eq_ci_cd(an_st, an_len, C_SRCDOC.off, C_SRCDOC.len) || m_eq_ci_cd(an_st, an_len, C_FORMACTION.off, C_FORMACTION.len) || m_eq_ci_cd(an_st, an_len, C_XLINK_HREF.off, C_XLINK_HREF.len)) {
      continue;
    }

    // 3. Rich HTML attribute markers
    if (m_eq_ci_cd(an_st, an_len, C_BGCOLOR.off, C_BGCOLOR.len) || m_eq_ci_cd(an_st, an_len, C_BACKGROUND.off, C_BACKGROUND.len) || m_eq_ci_cd(an_st, an_len, C_CELLPADDING.off, C_CELLPADDING.len)) {
      st[MS_SAN_RICH] = 1;
    }

    // 4. Inline style="..." sanitization
    if (m_eq_ci_cd(an_st, an_len, T_STYLE.off, T_STYLE.len)) {
      st[MS_SAN_STYLE_CNT] = st[MS_SAN_STYLE_CNT] + 1;
      if (has_val && av_len > 0) {
        let cap_s = av_len < 7600 ? av_len : 7600;
        // RS #580 R2 (B4.1): decode HTML entities of the style value (in place, once like a browser) BEFORE sanitizing
        cap_s = decode_entities_inplace(av_st, cap_s);
        let sl = sanitize_css_mem(av_st, cap_s, MH_CSS_ATTR, 7600);
        if (sl > 0 && op + an_len + sl + 8 <= dcap) {
          mem[dst + op] = 32; op += 1;
          m_cpy(dst + op, an_st, an_len); op += an_len;
          mem[dst + op] = 61; mem[dst + op + 1] = 34; op += 2;
          let k = 0;
          while (k < sl && op + 8 <= dcap) {
            let sc = mem[MH_CSS_ATTR + k];
            if (sc == 34) { op = m_ap_cd(dst + op, C_QUOT_ENT.off, C_QUOT_ENT.len) - dst; }
            else if (sc == 38) { op = m_ap_cd(dst + op, C_AMP_ENT.off, C_AMP_ENT.len) - dst; }
            else if (sc == 60) { op = m_ap_cd(dst + op, C_LT_ENT.off, C_LT_ENT.len) - dst; }
            else { mem[dst + op] = sc; op += 1; }
            k += 1;
          }
          mem[dst + op] = 34; op += 1;
        }
      }
      continue;
    }

    // 5. URL-bearing attributes (href, src, srcset, action, background, poster, data, cite)
    if (has_val && is_url_attr(an_st, an_len)) {
      if (m_eq_ci_cd(an_st, an_len, C_SRCSET.off, C_SRCSET.len)) {
        let bad_ss = 0;
        let ci = 0;
        while (ci < av_len) {
          while (ci < av_len && (mem[av_st + ci] <= 32 || mem[av_st + ci] == 44)) { ci += 1; }
          let cu_st = ci;
          while (ci < av_len && mem[av_st + ci] > 32 && mem[av_st + ci] != 44) { ci += 1; }
          if (ci > cu_st) {
            let nl = normalize_url_for_check(av_st + cu_st, ci - cu_st, 512);
            if (is_dangerous_norm_url(nl)) { bad_ss = 1; break; }
            if (is_img && is_remote_http_norm_url(nl)) { st[MS_SAN_REMOTE] = 1; }
          }
          while (ci < av_len && mem[av_st + ci] != 44) { ci += 1; }
        }
        if (bad_ss) { continue; }
      } else {
        let nl = normalize_url_for_check(av_st, av_len, 512);
        if (is_dangerous_norm_url(nl)) { continue; }
        if ((m_eq_ci_cd(an_st, an_len, C_BACKGROUND.off, C_BACKGROUND.len) || (is_img && m_eq_ci_cd(an_st, an_len, C_SRC.off, C_SRC.len))) && is_remote_http_norm_url(nl)) {
          st[MS_SAN_REMOTE] = 1;
        }
      }
    }

    // Emit safe attribute
    if (op + an_len + av_len + 8 <= dcap) {
      mem[dst + op] = 32; op += 1;
      m_cpy(dst + op, an_st, an_len); op += an_len;
      if (has_val) {
        mem[dst + op] = 61; mem[dst + op + 1] = 34; op += 2;
        let k = 0;
        while (k < av_len && op + 8 <= dcap) {
          let vc = mem[av_st + k];
          if (vc == 34) { op = m_ap_cd(dst + op, C_QUOT_ENT.off, C_QUOT_ENT.len) - dst; }
          // RS #589: a raw `<` in a value could close <textarea>/<title>/... early and turn the rest into markup
          else if (vc == 60) { op = m_ap_cd(dst + op, C_LT_ENT.off, C_LT_ENT.len) - dst; }
          else { mem[dst + op] = vc; op += 1; }
          k += 1;
        }
        mem[dst + op] = 34; op += 1;
      }
    }
  }
  return op;
}

// Sanitizes raw HTML mem[src..src+slen) into mem[dst..dst+dcap).
// Sets PM_IS_RICH_HTML and PM_HAS_REMOTE_IMG. Returns sanitized length.
func sanitize_html(src, slen, dst, dcap) {
  st[MS_SAN_RICH] = 0;
  st[MS_SAN_REMOTE] = 0;
  st[MS_SAN_STYLE_CNT] = 0;
  st[MS_TAG_WASTE] = 0;
  let dk_script = 0;
  let dk_iframe = 0;
  let dk_object = 0;
  let dk_applet = 0;
  let dk_form = 0;
  let dk_noscript = 0;
  let foreign = 0;

  let i = 0;
  let op = 0;
  while (i < slen && op < dcap) {
    let c = mem[src + i];
    if (c == 60) {
      if (!lt_opens_markup(src, i, slen)) {
        if (dk_script + dk_iframe + dk_object + dk_applet + dk_form + dk_noscript == 0) {
          if (op + 4 > dcap) { break; }
          op = m_ap_cd(dst + op, C_LT_ENT.off, C_LT_ENT.len) - dst;
        }
        i += 1; continue;
      }
      if (i + 3 < slen && mem[src + i + 1] == 33 && mem[src + i + 2] == 45 && mem[src + i + 3] == 45) {
        let j = i + 4;
        let found = 0;
        while (j + 2 < slen) {
          // RS #589: HTML5 also ends a comment at `--!>`
          if (j + 3 < slen && mem[src + j] == 45 && mem[src + j + 1] == 45 && mem[src + j + 2] == 33 && mem[src + j + 3] == 62) {
            i = j + 4; found = 1; break;
          }
          if (mem[src + j] == 45 && mem[src + j + 1] == 45 && mem[src + j + 2] == 62) {
            i = j + 3; found = 1; break;
          }
          j += 1;
        }
        if (!found) { i = slen; }
        continue;
      }
      if (i + 1 < slen && mem[src + i + 1] == 33) {
        // RS #580 R2 (B3): `<!...>` (doctype, CDATA, bogus comment) is DROPPED, never passed through. HTML5 ends a bogus
        // comment at the FIRST '>' regardless of quotes (`<!x "> <script>...`), so scan to it without quote tracking.
        let j = i + 2;
        while (j < slen && mem[src + j] != 62) { j += 1; }
        i = j + 1;
        continue;
      }

      // RS #602: `</`, `<?`, ... with no tag name is text. Decide before find_tag_end: stepping one byte after a
      // 16 KiB scan is quadratic on `</</</`.
      if (dk_script + dk_iframe + dk_object + dk_applet + dk_form + dk_noscript == 0) {
        let n_st = i + 1;
        if (n_st < slen && mem[src + n_st] == 47) { n_st += 1; }
        while (n_st < slen && mem[src + n_st] <= 32) { n_st += 1; }
        if (n_st >= slen || !(is_ascii_alnum(mem[src + n_st]) || mem[src + n_st] == 58 || mem[src + n_st] == 45)) {
          if (op + 4 <= dcap) { op = m_ap_cd(dst + op, C_LT_ENT.off, C_LT_ENT.len) - dst; }
          i += 1; continue;
        }
      }

      let te = find_tag_end(src, i, slen);
      let is_close = (i + 1 < te && mem[src + i + 1] == 47) ? 1 : 0;
      let t_st = i + 1 + is_close;
      while (t_st < te && mem[src + t_st] <= 32) { t_st += 1; }
      let t_en = t_st;
      while (t_en < te && (is_ascii_alnum(mem[src + t_en]) || mem[src + t_en] == 58 || mem[src + t_en] == 45)) { t_en += 1; }
      let tlen = t_en - t_st;

      let sc_p = te - 1;
      while (sc_p > t_en && mem[src + sc_p] <= 32) { sc_p -= 1; }
      let is_sc = (!is_close && sc_p >= t_en && mem[src + sc_p] == 47) ? 1 : 0;

      if (m_eq_ci_cd(src + t_st, tlen, T_SCRIPT.off, T_SCRIPT.len)) {
        // In HTML the content is raw text; inside <svg>/<math> it is markup, so only the depth is tracked there.
        if (!is_close && !is_sc && foreign == 0) {
          i = after_end_tag(src, raw_text_end(src, te + 1, slen, 1), slen);
          continue;
        }
        if (is_close) { if (dk_script > 0) { dk_script -= 1; } } else if (!is_sc) { dk_script += 1; }
        i = te + 1; continue;
      }
      if (m_eq_ci_cd(src + t_st, tlen, T_IFRAME.off, T_IFRAME.len)) {
        if (is_close) { if (dk_iframe > 0) { dk_iframe -= 1; } } else if (!is_sc) { dk_iframe += 1; }
        i = te + 1; continue;
      }
      if (m_eq_ci_cd(src + t_st, tlen, T_OBJECT.off, T_OBJECT.len)) {
        if (is_close) { if (dk_object > 0) { dk_object -= 1; } } else if (!is_sc) { dk_object += 1; }
        i = te + 1; continue;
      }
      if (m_eq_ci_cd(src + t_st, tlen, T_APPLET.off, T_APPLET.len)) {
        if (is_close) { if (dk_applet > 0) { dk_applet -= 1; } } else if (!is_sc) { dk_applet += 1; }
        i = te + 1; continue;
      }
      if (m_eq_ci_cd(src + t_st, tlen, T_FORM.off, T_FORM.len)) {
        if (is_close) { if (dk_form > 0) { dk_form -= 1; } } else if (!is_sc) { dk_form += 1; }
        i = te + 1; continue;
      }
      if (m_eq_ci_cd(src + t_st, tlen, T_NOSCRIPT.off, T_NOSCRIPT.len)) {
        if (is_close) { if (dk_noscript > 0) { dk_noscript -= 1; } } else if (!is_sc) { dk_noscript += 1; }
        i = te + 1; continue;
      }

      if (dk_script + dk_iframe + dk_object + dk_applet + dk_form + dk_noscript > 0) {
        i = te + 1; continue;
      }
      if (m_eq_ci_cd(src + t_st, tlen, T_EMBED.off, T_EMBED.len) || m_eq_ci_cd(src + t_st, tlen, T_BASE.off, T_BASE.len) || m_eq_ci_cd(src + t_st, tlen, T_LINK.off, T_LINK.len)) {
        i = te + 1; continue;
      }
      // RS #580 R2 (B3): EVERY <meta> is dropped (not only http-equiv ones): quote tricks hid http-equiv from the scan
      if (m_eq_ci_cd(src + t_st, tlen, T_META.off, T_META.len)) {
        i = te + 1; continue;
      }
      // RS #589: in foreign content <style> is parsed as markup, so its content is dropped there; SVG <animate>/<set>
      // can write `javascript:` into attributes, so those tags are dropped everywhere.
      if (m_eq_ci_cd(src + t_st, tlen, T_ANIMATE.off, T_ANIMATE.len) || m_eq_ci_cd(src + t_st, tlen, T_SET.off, T_SET.len)) {
        i = te + 1; continue;
      }
      if (m_eq_ci_cd(src + t_st, tlen, T_SVG.off, T_SVG.len) || m_eq_ci_cd(src + t_st, tlen, T_MATH.off, T_MATH.len)) {
        if (is_close) { if (foreign > 0) { foreign -= 1; } } else if (!is_sc) { foreign += 1; }
      }
      if (!is_close && m_eq_ci_cd(src + t_st, tlen, T_STYLE.off, T_STYLE.len)) {
        if (foreign > 0) {
          i = is_sc ? (te + 1) : after_end_tag(src, raw_text_end(src, te + 1, slen, 0), slen);
          continue;
        }
        st[MS_SAN_RICH] = 1;
        if (is_sc) { i = te + 1; continue; }
        if (op + 7 <= dcap) {
          mem[dst + op] = 60; op += 1;
          op = m_ap_cd(dst + op, T_STYLE.off, T_STYLE.len) - dst;
          mem[dst + op] = 62; op += 1;
        }
        let style_st = te + 1;
        let style_en = raw_text_end(src, style_st, slen, 0);
        // An unclosed <style> keeps its CSS and gets an end tag; reserve room for that tag.
        let open_end = style_en >= slen ? 1 : 0;
        if (style_en > style_st && (!open_end || op + 16 < dcap)) {
          let n = sanitize_css_mem(src + style_st, style_en - style_st, dst + op, dcap - op - (open_end ? 10 : 0));
          neutralize_css_lt(dst + op, n);
          op += n;
        }
        if (op + 8 <= dcap && (!open_end || style_en > style_st)) {
          mem[dst + op] = 60; mem[dst + op + 1] = 47; op += 2;
          op = m_ap_cd(dst + op, T_STYLE.off, T_STYLE.len) - dst;
          mem[dst + op] = 62; op += 1;
        }
        i = after_end_tag(src, style_en, slen);
        continue;
      }
      if (is_close) {
        if (op + tlen + 3 <= dcap) {
          mem[dst + op] = 60; mem[dst + op + 1] = 47; op += 2;
          m_cpy(dst + op, src + t_st, tlen); op += tlen;
          mem[dst + op] = 62; op += 1;
        }
        i = te + 1; continue;
      }

      let is_img = m_eq_ci_cd(src + t_st, tlen, T_IMG.off, T_IMG.len);
      if (is_img || m_eq_ci_cd(src + t_st, tlen, T_TABLE.off, T_TABLE.len)) {
        st[MS_SAN_RICH] = 1;
      }
      if (op + tlen + 2 <= dcap) {
        mem[dst + op] = 60; op += 1;
        m_cpy(dst + op, src + t_st, tlen); op += tlen;
      }
      let a_lim = is_sc ? sc_p : te;
      if (a_lim > t_en) {
        op = sanitize_tag_attrs(sp_mk(src + t_en, a_lim - t_en), dst, op, (dcap << 1) | (is_img ? 1 : 0));
      }
      if (is_sc && op + 2 <= dcap) { mem[dst + op] = 32; mem[dst + op + 1] = 47; op += 2; }
      if (op < dcap) { mem[dst + op] = 62; op += 1; }
      i = te + 1;
      continue;
    }

    if (dk_script + dk_iframe + dk_object + dk_applet + dk_form + dk_noscript > 0) {
      i += 1; continue;
    }
    // RS #580 R2 (N3): drop control characters (raw, UTF-8 C1 and numeric references like &#x8;) so the spool never
    // renders a tofu box.
    if (c == 38 && i + 1 < slen && mem[src + i + 1] == 35) {
      let nd = decode_num_ref_lenient(src, i, slen);
      let nconsumed = (nd >> 32) & 0xFFFFFFFF;
      if (nconsumed > 0 && is_ctl_cp((nd & 0xFFFFFFFF) - 2) == 1) {
        i += nconsumed; continue;
      }
    }
    if ((c < 32 && c != 9 && c != 10 && c != 12 && c != 13) || c == 127) { i += 1; continue; }
    if (c == 0xC2 && i + 1 < slen && mem[src + i + 1] >= 0x80 && mem[src + i + 1] <= 0x9F) { i += 2; continue; }
    mem[dst + op] = c;
    op += 1;
    i += 1;
  }

  if (st[MS_SAN_STYLE_CNT] >= 3 && slen > 1500) {
    st[MS_SAN_RICH] = 1;
  }
  st[PM_IS_RICH_HTML] = st[MS_SAN_RICH];
  st[PM_HAS_REMOTE_IMG] = st[MS_SAN_REMOTE];
  return op;
}

// ---------------- Spoolers (HTML Spool <= 2 MiB & Attachment/Inline Spool <= 25 MiB) ----------------

// Spools sanitized HTML bytes mem[data_off..data_off+data_len) to <data_dir>/email-html-spool/<sha256>.html
// with O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC (0600) + statx(AT_SYMLINK_NOFOLLOW) S_IFREG dedup check.
func spool_html(data_off, data_len) {
  if (data_len <= 0 || data_len > MAX_HTML_BYTES) { return -1; }
  let cur_s = region_len(sha_msg);
  if (cur_s < data_len) { region_grow(sha_msg, data_len - cur_s); }
  let i = 0;
  while (i < data_len) { sha_msg[i] = mem[data_off + i]; i += 1; }
  if (sha256::digest_hex(0, data_len, 0) != 64) { return -2; }

  // Relative path: email-html-spool/<64hex>.html
  let rel_len = K_HTML_SPOOL_REL.len + 64 + K_HTML_EXT.len;
  let rel_p = hdr_alloc(rel_len);
  if (rel_p == 0) { return -3; }
  let rp = m_ap_cd(rel_p, K_HTML_SPOOL_REL.off, K_HTML_SPOOL_REL.len);
  i = 0;
  while (i < 64) { mem[rp + i] = sha_out[i]; i += 1; }
  rp += 64;
  rp = m_ap_cd(rp, K_HTML_EXT.off, K_HTML_EXT.len);
  mem[rp] = 0;

  // Build absolute path in aux[AUX_STR..] (disjoint from mem[data_off]!)
  let dd_len = st[ST_DD_LEN];
  let ap = AUX_STR;
  i = 0;
  while (i < dd_len) { aux[ap + i] = mem[M_DATA_DIR + i]; i += 1; }
  ap += dd_len;
  aux[ap] = 47; ap += 1;
  i = 0;
  while (i < rel_len) { aux[ap + i] = mem[rel_p + i]; i += 1; }
  ap += rel_len;
  aux[ap] = 0;
  let abs_len = ap - AUX_STR;

  // Atomic exclusive create (0xA00C1 = O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC, 0600 = 0x180)
  let fd = c_open(@aux(AUX_STR, abs_len + 1), 0xA00C1, 0x180);
  if (fd >= 0) {
    c_fchmod(fd, 0x180);
    let sent = 0;
    while (sent < data_len) {
      let chunk = data_len - sent;
      if (chunk > 65536) { chunk = 65536; }
      let w = c_write(fd, @mem(data_off + sent, chunk), chunk);
      if (w <= 0) { break; }
      sent += w;
    }
    c_close(fd);
    if (sent != data_len) { return -4; }
  } else {
    // Dedup hit: MUST verify statx(AT_SYMLINK_NOFOLLOW) confirms S_IFREG (rejects symlinks!)
    let k = 0;
    while (k <= abs_len) { mem[M_TMP2 + k] = aux[AUX_STR + k]; k += 1; }
    aux_zero(AUX_STAT, 256);
    if (c_statx(-100, @mem(M_TMP2, abs_len + 1), 256, 513, @aux(AUX_STAT, 256)) != 0) {
      return -4;
    }
    let stx_mode = aux_ld16le(AUX_STAT + 28);
    if ((stx_mode & 0xF000) != 0x8000) {
      return -5;
    }
  }

  st[PM_HTML_PATH] = sp_mk(rel_p, rel_len);
  st[PM_HAS_HTML] = 1;
  return 0;
}

// Processes a text/html MIME part: decodes, runs html_to_clean_text (if no plain text yet),
// sanitizes HTML (<= 2 MiB), and spools to email-html-spool/<sha256>.html.
func process_html_part(b_st, body_len, cte, cs) {
  if (st[MS_HAS_HTML] != 0 || body_len <= 0) { return 0; }
  if (em_ensure_mem(HTML_MEM_NEED) < 0) { return -1; }

  let probe_cap = MAX_HTML_BYTES + 1;
  let dl = 0;
  let over_cap = 0;
  if (cte == 1) {
    dl = b64_dec_io_to_mem(b_st, body_len, HTML_RAW_OFF, probe_cap);
    if (dl > MAX_HTML_BYTES) { over_cap = 1; dl = MAX_HTML_BYTES; }
  } else if (cte == 2) {
    dl = qp_dec_io_to_mem(b_st, body_len, HTML_RAW_OFF, probe_cap);
    if (dl > MAX_HTML_BYTES) { over_cap = 1; dl = MAX_HTML_BYTES; }
  } else {
    if (body_len > MAX_HTML_BYTES) { over_cap = 1; dl = MAX_HTML_BYTES; }
    else { dl = body_len; }
    let k = 0;
    while (k < dl) { mem[HTML_RAW_OFF + k] = io[b_st + k]; k += 1; }
  }

  dl = utf8_in_place(HTML_RAW_OFF, dl, MAX_HTML_BYTES + 4, over_cap ? cs + UTF_CUT : cs);
  if (dl > MAX_HTML_BYTES) { over_cap = 1; dl = MAX_HTML_BYTES; }
  while (dl > 0 && (mem[HTML_RAW_OFF + dl - 1] == 10 || mem[HTML_RAW_OFF + dl - 1] == 13)) { dl -= 1; }

  // Always populate clean plain text fallback if no non-empty text/plain yet
  if (st[MS_HAS_PLAIN] == 0) {
    let text_in = dl < 500000 ? dl : 500000;
    let cl = html_to_clean_text(HTML_RAW_OFF, text_in, M_MIME_TEXT, 500000);
    cl = utf8_in_place(M_MIME_TEXT, cl, 500000, UTF_CUT + 1);
    st[PM_BODY_OFF] = M_MIME_TEXT;
    st[PM_BODY_LEN] = cl;
  }

  // Enforce strict <= 2 MiB cap for HTML spool
  if (over_cap) {
    st[PM_HAS_HTML] = 0;
    st[PM_HTML_PATH] = 0;
    st[PM_IS_RICH_HTML] = 0;
    st[PM_HAS_REMOTE_IMG] = 0;
    st[MS_HAS_HTML] = 1;
    return 0;
  }

  let san_len = sanitize_html(HTML_RAW_OFF, dl, HTML_SAN_OFF, MAX_HTML_BYTES);
  if (san_len > 0 && san_len <= MAX_HTML_BYTES) {
    if (spool_html(HTML_SAN_OFF, san_len) < 0) {
      st[PM_HAS_HTML] = 0;
      st[PM_HTML_PATH] = 0;
      st[PM_IS_RICH_HTML] = 0;
      st[PM_HAS_REMOTE_IMG] = 0;
    }
  } else {
    st[PM_HAS_HTML] = 0;
    st[PM_HTML_PATH] = 0;
    st[PM_IS_RICH_HTML] = 0;
    st[PM_HAS_REMOTE_IMG] = 0;
  }
  st[MS_HAS_HTML] = 1;
  return 0;
}

// Infers safe file extension from MIME type in mem[mime_off..mime_off+mime_len) into mem[dst..].
func infer_ext_from_mime(mime_off, mime_len, dst) {
  if (m_eq_ci_cd(mime_off, mime_len, K_M_PNG.off, K_M_PNG.len)) { m_ap_cd(dst, K_PNG_EXT.off, K_PNG_EXT.len); return K_PNG_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_JPEG.off, K_M_JPEG.len) || m_eq_ci_cd(mime_off, mime_len, K_M_JPG.off, K_M_JPG.len)) { m_ap_cd(dst, K_JPG_EXT.off, K_JPG_EXT.len); return K_JPG_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_GIF.off, K_M_GIF.len)) { m_ap_cd(dst, K_GIF_EXT.off, K_GIF_EXT.len); return K_GIF_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_WEBP.off, K_M_WEBP.len)) { m_ap_cd(dst, K_WEBP_EXT.off, K_WEBP_EXT.len); return K_WEBP_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_BMP.off, K_M_BMP.len)) { m_ap_cd(dst, K_BMP_EXT.off, K_BMP_EXT.len); return K_BMP_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_SVG.off, K_M_SVG.len)) { m_ap_cd(dst, K_SVG_EXT.off, K_SVG_EXT.len); return K_SVG_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_ICO1.off, K_M_ICO1.len) || m_eq_ci_cd(mime_off, mime_len, K_M_ICO2.off, K_M_ICO2.len)) { m_ap_cd(dst, K_ICO_EXT.off, K_ICO_EXT.len); return K_ICO_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_PDF.off, K_M_PDF.len)) { m_ap_cd(dst, K_PDF_EXT.off, K_PDF_EXT.len); return K_PDF_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_CSV.off, K_M_CSV.len)) { m_ap_cd(dst, K_CSV_EXT.off, K_CSV_EXT.len); return K_CSV_EXT.len; }
  if (m_eq_ci_cd(mime_off, mime_len, K_M_ZIP.off, K_M_ZIP.len)) { m_ap_cd(dst, K_ZIP_EXT.off, K_ZIP_EXT.len); return K_ZIP_EXT.len; }
  m_ap_cd(dst, K_BIN_EXT.off, K_BIN_EXT.len);
  return K_BIN_EXT.len;
}

// Writes decoded attachment/inline bytes mem[data_off..data_off+data_len) to <data_dir>/attachments-spool/<sha256>.<ext>
// using O_CREAT|O_WRONLY|O_EXCL|O_NOFOLLOW|O_CLOEXEC (0600) for SHA-256 deduplication!
// inline_cid_sp: sp_mk(MH_CID1, cid_len) if inline cid:, else 0.
func spool_attachment(data_off, data_len, fn_sp, inline_cid_sp) {
  let idx = st[PM_ATT_COUNT];
  if (idx >= PM_MAX_ATTS || data_len <= 0 || data_len > MAX_ATT_BYTES) { return -1; }
  let fn_off = sp_off(fn_sp); let fn_len = sp_len(fn_sp);
  let cid_off = sp_off(inline_cid_sp); let cid_len = sp_len(inline_cid_sp);

  // Ensure sha256.msg can hold data_len
  let cur_s = region_len(sha_msg);
  if (cur_s < data_len) { region_grow(sha_msg, data_len - cur_s); }
  let i = 0;
  while (i < data_len) { sha_msg[i] = mem[data_off + i]; i += 1; }
  if (sha256::digest_hex(0, data_len, 0) != 64) { return -2; }

  // Copy 64-char sha256 hex into att string pool
  let sha_p = att_alloc(64);
  if (sha_p == 0) { return -3; }
  i = 0;
  while (i < 64) { mem[sha_p + i] = sha_out[i]; i += 1; }
  mem[sha_p + 64] = 0;

  // Copy mime type first (needed to infer extension when filename missing!)
  let ct_len = 0;
  while (ct_len < 128 && mem[MH_CT1 + ct_len] != 0 && mem[MH_CT1 + ct_len] != 59 && mem[MH_CT1 + ct_len] > 32) {
    ct_len += 1;
  }
  let mime_p = 0;
  if (ct_len > 0) {
    mime_p = att_alloc(ct_len);
    if (mime_p == 0) { return -3; }
    i = 0;
    while (i < ct_len) { mem[mime_p + i] = to_lo(mem[MH_CT1 + i]); i += 1; }
    mem[mime_p + ct_len] = 0;
  } else {
    ct_len = K_DEF_MIME.len;
    mime_p = att_alloc(ct_len);
    if (mime_p == 0) { return -3; }
    m_ap_cd(mime_p, K_DEF_MIME.off, ct_len);
    mem[mime_p + ct_len] = 0;
  }

  // Decode & sanitize filename (or synthesize from MIME when missing)
  let dfn_len = fn_len > 0 ? decode_rfc2047(fn_off, fn_len, MH_FN2, 240) : 0;
  dfn_len = utf8_in_place(MH_FN2, dfn_len, 240, (fn_len >= 240 || dfn_len >= 240) ? UTF_CUT : 0);
  let ext_off = M_TMP2;
  let ext_len = 0;

  if (dfn_len > 0) {
    // Extract safe extension from filename (last '.' with 1..8 alnum chars)
    let dot = -1;
    i = dfn_len - 1;
    while (i >= 0) { if (mem[MH_FN2 + i] == 46) { dot = i; break; } i -= 1; }
    if (dot >= 0 && dfn_len - dot - 1 >= 1 && dfn_len - dot - 1 <= 8) {
      let ok = 1;
      let k = dot + 1;
      while (k < dfn_len) {
        let c = to_lo(mem[MH_FN2 + k]);
        if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57))) { ok = 0; break; }
        mem[M_TMP2 + (k - dot - 1)] = c;
        k += 1;
      }
      if (ok) { ext_len = dfn_len - dot - 1; }
    }
  }
  if (ext_len == 0) {
    ext_len = infer_ext_from_mime(mime_p, ct_len, M_TMP2);
  }
  if (dfn_len <= 0) {
    if (cid_len > 0) {
      let fp = m_ap_cd(MH_FN2, K_INLINE_PFX.off, K_INLINE_PFX.len);
      fp = m_cpy(fp, M_TMP2, ext_len);
      dfn_len = fp - MH_FN2;
    } else {
      dfn_len = K_DEF_FNAME.len;
      m_ap_cd(MH_FN2, K_DEF_FNAME.off, K_DEF_FNAME.len);
    }
  }

  let fn_p = att_alloc(dfn_len);
  if (fn_p == 0) { return -3; }
  let fnp_len = 0;
  i = 0;
  while (i < dfn_len) {
    let c = mem[MH_FN2 + i];
    if (c == 47 || c == 92 || c < 32) { c = 95; }
    mem[fn_p + fnp_len] = c;
    fnp_len += 1;
    i += 1;
  }
  mem[fn_p + fnp_len] = 0;

  // Build relative path: attachments-spool/<sha256>.<ext>
  let rel_len = K_SPOOL_REL.len + 64 + 1 + ext_len;
  let rel_p = att_alloc(rel_len);
  if (rel_p == 0) { return -3; }
  let rp = m_ap_cd(rel_p, K_SPOOL_REL.off, K_SPOOL_REL.len);
  rp = m_cpy(rp, sha_p, 64);
  mem[rp] = 46; rp += 1;
  rp = m_cpy(rp, ext_off, ext_len);
  mem[rp] = 0;

  // Build absolute path in aux[AUX_STR..] for O_NOFOLLOW write (disjoint from mem[data_off]!)
  let dd_len = st[ST_DD_LEN];
  let ap = AUX_STR;
  i = 0;
  while (i < dd_len) { aux[ap + i] = mem[M_DATA_DIR + i]; i += 1; }
  ap += dd_len;
  aux[ap] = 47; ap += 1;
  i = 0;
  while (i < rel_len) { aux[ap + i] = mem[rel_p + i]; i += 1; }
  ap += rel_len;
  aux[ap] = 0;
  let abs_len = ap - AUX_STR;

  // Atomic exclusive create (0xA00C1 = O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC, 0600 = 0x180).
  let fd = c_open(@aux(AUX_STR, abs_len + 1), 0xA00C1, 0x180);
  if (fd >= 0) {
    c_fchmod(fd, 0x180);
    let sent = 0;
    while (sent < data_len) {
      let chunk = data_len - sent;
      if (chunk > 65536) { chunk = 65536; }
      let w = c_write(fd, @mem(data_off + sent, chunk), chunk);
      if (w <= 0) { break; }
      sent += w;
    }
    c_close(fd);
    if (sent != data_len) { return -4; }
  } else {
    let k = 0;
    while (k <= abs_len) { mem[M_TMP2 + k] = aux[AUX_STR + k]; k += 1; }
    aux_zero(AUX_STAT, 256);
    if (c_statx(-100, @mem(M_TMP2, abs_len + 1), 256, 513, @aux(AUX_STAT, 256)) != 0) {
      return -4;
    }
    let stx_mode = aux_ld16le(AUX_STAT + 28);
    if ((stx_mode & 0xF000) != 0x8000) {
      return -5;
    }
  }

  // Determine attachment_type
  let t_off = K_TYPE_FILE.off; let t_len = K_TYPE_FILE.len;
  if (ct_len >= 6 && m_eq_ci_cd(mime_p, 6, K_IMG_PFX.off, K_IMG_PFX.len)) { t_off = K_TYPE_IMAGE.off; t_len = K_TYPE_IMAGE.len; }
  else if (ct_len >= 6 && m_eq_ci_cd(mime_p, 6, K_VID_PFX.off, K_VID_PFX.len)) { t_off = K_TYPE_VIDEO.off; t_len = K_TYPE_VIDEO.len; }
  else if (ct_len >= 6 && m_eq_ci_cd(mime_p, 6, K_AUD_PFX.off, K_AUD_PFX.len)) { t_off = K_TYPE_AUDIO.off; t_len = K_TYPE_AUDIO.len; }
  let type_p = att_alloc(t_len);
  if (type_p == 0) { return -3; }
  m_ap_cd(type_p, t_off, t_len);
  mem[type_p + t_len] = 0;

  let cid_sp_out = 0;
  if (cid_len > 0) {
    let cp = att_alloc(cid_len);
    if (cp > 0) {
      m_cpy(cp, cid_off, cid_len);
      mem[cp + cid_len] = 0;
      cid_sp_out = sp_mk(cp, cid_len);
    }
  }

  let slot = PM_ATT_BASE + idx * PM_ATT_STRIDE;
  st[slot + 0] = sp_mk(fn_p, fnp_len);
  st[slot + 1] = sp_mk(mime_p, ct_len);
  st[slot + 2] = sp_mk(type_p, t_len);
  st[slot + 3] = sp_mk(rel_p, rel_len);
  st[slot + 4] = data_len;
  st[slot + 5] = sp_mk(sha_p, 64);
  st[slot + 6] = cid_sp_out;
  st[slot + 7] = cid_len > 0 ? 1 : 0;
  st[PM_ATT_COUNT] = idx + 1;
  return 0;
}

// ---------------- Multi-layer MIME Parser (depth 0..3) ----------------

func find_body_start(st_off, en_off) {
  let i = st_off;
  while (i < en_off) {
    if (i + 3 < en_off && io[i] == 13 && io[i + 1] == 10 && io[i + 2] == 13 && io[i + 3] == 10) { return i + 4; }
    if (i + 1 < en_off && io[i] == 10 && io[i + 1] == 10) { return i + 2; }
    i += 1;
  }
  return en_off;
}

func parse_cte(voff, vlen) {
  if (m_find_ci_cd(voff, vlen, K_BASE64.off, K_BASE64.len) >= 0) { return 1; }
  if (m_find_ci_cd(voff, vlen, K_QP.off, K_QP.len) >= 0) { return 2; }
  return 0;
}

func bnd_buf_for_depth(d) {
  if (d == 0) { return MH_BND0; }
  if (d == 1) { return MH_BND1; }
  if (d == 2) { return MH_BND2; }
  return MH_BND3;
}

// Normalizes Content-ID value in mem[src..src+slen) into MH_CID1: strips outer whitespace + '<'/'>', lowercases.
func normalize_cid(src, slen) {
  let s = 0; let e = slen;
  while (s < e && mem[src + s] <= 32) { s += 1; }
  while (e > s && mem[src + e - 1] <= 32) { e -= 1; }
  if (s < e && mem[src + s] == 60) { s += 1; }
  if (e > s && mem[src + e - 1] == 62) { e -= 1; }
  while (s < e && mem[src + s] <= 32) { s += 1; }
  while (e > s && mem[src + e - 1] <= 32) { e -= 1; }
  let op = 0;
  let i = s;
  while (i < e && op < 250) {
    let c = mem[src + i];
    if (c > 32 && c != 127) {
      mem[MH_CID1 + op] = to_lo(c);
      op += 1;
    }
    i += 1;
  }
  mem[MH_CID1 + op] = 0;
  return op;
}

// Processes a single MIME part: headers in io[p_st..b_st), body in io[b_st..p_en).
// Supports nested multipart/* up to depth 3 (MH_BND0..MH_BND3)!
func handle_mime_part(p_st, p_en, depth) {
  let b_st = find_body_start(p_st, p_en);
  let ct_len = 0;
  let cd_len = 0;
  let cid_len = 0;
  let cte = 0;
  mem[MH_CT1] = 0;
  mem[MH_CD1] = 0;
  mem[MH_CID1] = 0;

  let pos = p_st;
  while (pos < b_st) {
    let ln = 0;
    while (pos < b_st) {
      let c = io[pos];
      pos += 1;
      if (c == 13) { continue; }
      if (c == 10) {
        if (pos < b_st && (io[pos] == 32 || io[pos] == 9)) {
          if (ln < 4090) { mem[MH_LINE + ln] = 32; ln += 1; }
          continue;
        }
        break;
      }
      if (ln < 4090) { mem[MH_LINE + ln] = c; ln += 1; }
    }
    if (ln == 0) { break; }
    let colon = 0;
    while (colon < ln && mem[MH_LINE + colon] != 58) { colon += 1; }
    if (colon >= ln) { continue; }
    let vst = colon + 1;
    while (vst < ln && (mem[MH_LINE + vst] == 32 || mem[MH_LINE + vst] == 9)) { vst += 1; }
    let vlen = ln - vst;
    while (vlen > 0 && mem[MH_LINE + vst + vlen - 1] <= 32) { vlen -= 1; }
    if (m_eq_ci_cd(MH_LINE, colon, K_CTYPE.off, K_CTYPE.len)) {
      ct_len = vlen < 500 ? vlen : 500;
      m_cpy(MH_CT1, MH_LINE + vst, ct_len);
      mem[MH_CT1 + ct_len] = 0;
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CTE.off, K_CTE.len)) {
      cte = parse_cte(MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CDISP.off, K_CDISP.len)) {
      cd_len = vlen < 500 ? vlen : 500;
      m_cpy(MH_CD1, MH_LINE + vst, cd_len);
      mem[MH_CD1 + cd_len] = 0;
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CID.off, K_CID.len)) {
      cid_len = normalize_cid(MH_LINE + vst, vlen);
    }
  }

  let body_len = p_en - b_st;
  if (body_len <= 0) { return 0; }

  // Nested multipart? Recurse up to depth 3 using dedicated boundary buffer MH_BND1..MH_BND3!
  if (depth < 3 && ct_len >= 10 && m_find_ci_cd(MH_CT1, ct_len, K_MULTIPART.off, K_MULTIPART.len) >= 0) {
    let nbnd = bnd_buf_for_depth(depth + 1);
    let bl = extract_param(sp_mk(MH_CT1, ct_len), sp_mk(K_BOUNDARY.off, K_BOUNDARY.len), nbnd, 200);
    if (bl > 0) {
      parse_multipart_body(b_st, p_en, sp_mk(nbnd, bl), depth + 1);
      return 0;
    }
  }

  // Classify part: attachment, inline cid:, text/plain, or text/html
  let fn_len = 0;
  if (cd_len > 0) { fn_len = extract_param(sp_mk(MH_CD1, cd_len), sp_mk(K_FILENAME.off, K_FILENAME.len), MH_FN1, 240); }
  if (fn_len == 0 && ct_len > 0) { fn_len = extract_param(sp_mk(MH_CT1, ct_len), sp_mk(K_NAME.off, K_NAME.len), MH_FN1, 240); }
  let is_att = 0;
  if (cd_len > 0 && m_find_ci_cd(MH_CD1, cd_len, K_ATTACHMENT.off, K_ATTACHMENT.len) >= 0) { is_att = 1; }
  let is_plain = (ct_len == 0 || m_find_ci_cd(MH_CT1, ct_len, K_TEXT_PLAIN.off, K_TEXT_PLAIN.len) >= 0) ? 1 : 0;
  let is_html = (ct_len > 0 && m_find_ci_cd(MH_CT1, ct_len, K_TEXT_HTML.off, K_TEXT_HTML.len) >= 0) ? 1 : 0;
  if (!is_plain && !is_html) {
    if (fn_len > 0 || cid_len > 0) { is_att = 1; }
    else if (cd_len > 0 && m_find_ci_cd(MH_CD1, cd_len, K_INLINE.off, K_INLINE.len) >= 0) { is_att = 1; }
  }

  if (is_att) {
    let cid_sp = cid_len > 0 ? sp_mk(MH_CID1, cid_len) : 0;
    let fn_sp = fn_len > 0 ? sp_mk(MH_FN1, fn_len) : 0;
    if (cte == 0) {
      if (body_len > MAX_ATT_BYTES) { return 0; }
      if (em_ensure_mem(M_DYNAMIC + body_len + 64) < 0) { return -1; }
      let k = 0;
      while (k < body_len) { mem[M_DYNAMIC + k] = io[b_st + k]; k += 1; }
      if (body_len > 0) { spool_attachment(M_DYNAMIC, body_len, fn_sp, cid_sp); }
      return 0;
    }
    let probe_cap = MAX_ATT_BYTES + 1;
    let est = body_len < probe_cap ? body_len : probe_cap;
    if (em_ensure_mem(M_DYNAMIC + est + 64) < 0) { return -1; }
    let dlen = 0;
    if (cte == 1) { dlen = b64_dec_io_to_mem(b_st, body_len, M_DYNAMIC, probe_cap); }
    else { dlen = qp_dec_io_to_mem(b_st, body_len, M_DYNAMIC, probe_cap); }
    if (dlen > MAX_ATT_BYTES) { return 0; }
    if (dlen > 0) { spool_attachment(M_DYNAMIC, dlen, fn_sp, cid_sp); }
    return 0;
  }

  // Dual representation: save BOTH clean text/plain AND sanitized text/html spool!
  let cap = 500000;
  if (is_plain && st[MS_HAS_PLAIN] == 0) {
    let dl = 0;
    if (cte == 1) { dl = b64_dec_io_to_mem(b_st, body_len, M_MIME_TEXT, cap); }
    else if (cte == 2) { dl = qp_dec_io_to_mem(b_st, body_len, M_MIME_TEXT, cap); }
    else {
      dl = body_len < cap ? body_len : cap;
      let k = 0;
      while (k < dl) { mem[M_MIME_TEXT + k] = io[b_st + k]; k += 1; }
    }
    let cs = content_type_charset(MH_CT1, ct_len);
    dl = utf8_in_place(M_MIME_TEXT, dl, cap, dl >= cap ? cs + UTF_CUT : cs);
    while (dl > 0 && (mem[M_MIME_TEXT + dl - 1] == 10 || mem[M_MIME_TEXT + dl - 1] == 13)) { dl -= 1; }
    // Only lock MS_HAS_PLAIN if plain text actually has visible characters (otherwise let HTML fallback fill text_content!)
    let has_vis = 0;
    let k = 0;
    while (k < dl) { if (mem[M_MIME_TEXT + k] > 32) { has_vis = 1; break; } k += 1; }
    if (has_vis) {
      st[PM_BODY_OFF] = M_MIME_TEXT;
      st[PM_BODY_LEN] = dl;
      st[MS_HAS_PLAIN] = 1;
    }
  } else if (is_html && st[MS_HAS_HTML] == 0) {
    process_html_part(b_st, body_len, cte, content_type_charset(MH_CT1, ct_len));
  }
  return 0;
}

// Finds "--<boundary>" starting at or after pos in io[pos..en_off). Returns index of "--" or -1.
func find_boundary_io(pos, en_off, bnd_off, bnd_len) {
  let need = bnd_len + 2;
  let i = pos;
  while (i + need <= en_off) {
    if (io[i] == 45 && io[i + 1] == 45) {
      let ok = 1;
      let j = 0;
      while (j < bnd_len) {
        if (io[i + 2 + j] != mem[bnd_off + j]) { ok = 0; break; }
        j += 1;
      }
      if (ok) { return i; }
    }
    i += 1;
  }
  return -1;
}

func parse_multipart_body(b_st, p_en, bnd_sp, depth) {
  let bnd_off = sp_off(bnd_sp); let bnd_len = sp_len(bnd_sp);
  let cur = find_boundary_io(b_st, p_en, bnd_off, bnd_len);
  let parts = 0;
  while (cur >= 0 && parts < 64) {
    let after = cur + 2 + bnd_len;
    if (after + 1 < p_en && io[after] == 45 && io[after + 1] == 45) { break; }
    while (after < p_en && io[after] != 10) { after += 1; }
    if (after < p_en && io[after] == 10) { after += 1; }
    let nxt = find_boundary_io(after, p_en, bnd_off, bnd_len);
    if (nxt < 0) { break; }
    let part_end = nxt;
    if (part_end > after && io[part_end - 1] == 10) { part_end -= 1; }
    if (part_end > after && io[part_end - 1] == 13) { part_end -= 1; }
    handle_mime_part(after, part_end, depth);
    cur = nxt;
    parts += 1;
  }
  return 0;
}

func store_hdr_span(slot, src, len) {
  if (len <= 0) { return 0; }
  let n = len < 2048 ? len : 2048;
  let cs = len > 2048 ? UTF_CUT : 0;
  if (utf8_scan(src, n) != 1) {
    n = utf8_fix(src, n, sp_mk(MH_CSS_ATTR, 2048), cs);
    src = MH_CSS_ATTR;
  }
  let p = hdr_alloc(n);
  if (p == 0) { return 0; }
  m_cpy(p, src, n);
  mem[p + n] = 0;
  st[slot] = sp_mk(p, n);
  return 0;
}

// Main entry: parses raw RFC 5322 email stored at io[raw_off..raw_off+raw_len).
export func parse_raw_email(raw_off, raw_len) {
  st[MS_HDR_POS] = MH_CUR;
  st[PM_ATT_STR_POS] = M_MIME_ATTS;
  st[PM_ATT_COUNT] = 0;
  st[MS_HAS_PLAIN] = 0;
  st[MS_HAS_HTML] = 0;
  st[MS_TOP_CTE] = 0;
  st[MS_TOP_CT_LEN] = 0;
  st[MS_TOP_IS_MP] = 0;
  st[MS_TOP_BND_LEN] = 0;
  st[MS_TOP_IS_HTML] = 0;
  st[MS_AUTH_SPF_L] = 0;
  st[MS_AUTH_DKIM_L] = 0;
  st[MS_AUTH_DMARC_L] = 0;
  st[PM_FROM_EMAIL] = 0;
  st[PM_FROM_NAME] = 0;
  st[PM_TO] = 0;
  st[PM_CC] = 0;
  st[PM_REPLY_TO] = 0;
  st[PM_SUBJECT] = 0;
  st[PM_NORM_SUBJ] = 0;
  st[PM_MSG_ID] = 0;
  st[PM_IN_REPLY_TO] = 0;
  st[PM_REFERENCES] = 0;
  st[PM_DATE] = 0;
  st[PM_DATE_ISO] = 0;
  st[PM_HTML_PATH] = 0;
  st[PM_HAS_HTML] = 0;
  st[PM_IS_RICH_HTML] = 0;
  st[PM_HAS_REMOTE_IMG] = 0;
  st[PM_LIST_UNSUB] = 0;
  st[PM_AUTH_SUMMARY] = 0;
  st[PM_HTML_VERSION] = 2;
  st[PM_BODY_OFF] = M_MIME_TEXT;
  st[PM_BODY_LEN] = 0;

  let en = raw_off + raw_len;
  let b_st = find_body_start(raw_off, en);

  // Parse top-level unfolded headers
  let pos = raw_off;
  while (pos < b_st) {
    let ln = 0;
    while (pos < b_st) {
      let c = io[pos];
      pos += 1;
      if (c == 13) { continue; }
      if (c == 10) {
        if (pos < b_st && (io[pos] == 32 || io[pos] == 9)) {
          if (ln < 8190) { mem[MH_LINE + ln] = 32; ln += 1; }
          continue;
        }
        break;
      }
      if (ln < 8190) { mem[MH_LINE + ln] = c; ln += 1; }
    }
    if (ln == 0) { break; }
    let colon = 0;
    while (colon < ln && mem[MH_LINE + colon] != 58) { colon += 1; }
    if (colon >= ln) { continue; }
    let vst = colon + 1;
    while (vst < ln && (mem[MH_LINE + vst] == 32 || mem[MH_LINE + vst] == 9)) { vst += 1; }
    let vlen = ln - vst;
    while (vlen > 0 && mem[MH_LINE + vst + vlen - 1] <= 32) { vlen -= 1; }
    if (m_eq_ci_cd(MH_LINE, colon, K_FROM.off, K_FROM.len)) {
      parse_from_addr(MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_TO.off, K_TO.len)) {
      store_hdr_span(PM_TO, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CC.off, K_CC.len)) {
      store_hdr_span(PM_CC, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_REPLY_TO.off, K_REPLY_TO.len)) {
      store_hdr_span(PM_REPLY_TO, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_SUBJECT.off, K_SUBJECT.len)) {
      let dl = decode_rfc2047(MH_LINE + vst, vlen, M_TMP2, 2048);
      dl = utf8_in_place(M_TMP2, dl, 2048, dl >= 2048 ? UTF_CUT : 0);
      store_hdr_span(PM_SUBJECT, M_TMP2, dl);
      let nl = normalize_subject(M_TMP2, dl, M_TMP3, 2048);
      store_hdr_span(PM_NORM_SUBJ, M_TMP3, nl);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_MSG_ID.off, K_MSG_ID.len)) {
      store_hdr_span(PM_MSG_ID, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_IN_REPLY_TO.off, K_IN_REPLY_TO.len)) {
      store_hdr_span(PM_IN_REPLY_TO, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_REFERENCES.off, K_REFERENCES.len)) {
      store_hdr_span(PM_REFERENCES, MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_DATE.off, K_DATE.len)) {
      store_hdr_span(PM_DATE, MH_LINE + vst, vlen);
      if (st[PM_DATE_ISO] == 0) {
        let iso_l = parse_rfc5322_date(MH_LINE + vst, vlen, M_TMP2);
        if (iso_l == 24) { store_hdr_span(PM_DATE_ISO, M_TMP2, 24); }
      }
    } else if (m_eq_ci_cd(MH_LINE, colon, K_LIST_UNSUB.off, K_LIST_UNSUB.len)) {
      parse_list_unsubscribe(MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_AUTH_RES.off, K_AUTH_RES.len)) {
      parse_auth_results(MH_LINE + vst, vlen);
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CTYPE.off, K_CTYPE.len)) {
      let cl = vlen < 500 ? vlen : 500;
      m_cpy(MH_CT0, MH_LINE + vst, cl);
      mem[MH_CT0 + cl] = 0;
      st[MS_TOP_CT_LEN] = cl;
      if (m_find_ci_cd(MH_CT0, cl, K_MULTIPART.off, K_MULTIPART.len) >= 0) {
        st[MS_TOP_IS_MP] = 1;
        st[MS_TOP_BND_LEN] = extract_param(sp_mk(MH_CT0, cl), sp_mk(K_BOUNDARY.off, K_BOUNDARY.len), MH_BND0, 200);
      } else if (m_find_ci_cd(MH_CT0, cl, K_TEXT_HTML.off, K_TEXT_HTML.len) >= 0) {
        st[MS_TOP_IS_HTML] = 1;
      }
    } else if (m_eq_ci_cd(MH_LINE, colon, K_CTE.off, K_CTE.len)) {
      st[MS_TOP_CTE] = parse_cte(MH_LINE + vst, vlen);
    }
  }
  finalize_auth_summary();

  // Body decoding
  if (st[MS_TOP_IS_MP] == 1 && st[MS_TOP_BND_LEN] > 0) {
    parse_multipart_body(b_st, en, sp_mk(MH_BND0, st[MS_TOP_BND_LEN]), 0);
  } else {
    let body_len = en - b_st;
    if (body_len > 0) {
      let cap = 500000;
      let cte = st[MS_TOP_CTE];
      let cs = content_type_charset(MH_CT0, st[MS_TOP_CT_LEN]);
      if (st[MS_TOP_IS_HTML] == 1) {
        process_html_part(b_st, body_len, cte, cs);
      } else {
        let dl = 0;
        if (cte == 1) { dl = b64_dec_io_to_mem(b_st, body_len, M_MIME_TEXT, cap); }
        else if (cte == 2) { dl = qp_dec_io_to_mem(b_st, body_len, M_MIME_TEXT, cap); }
        else {
          dl = body_len < cap ? body_len : cap;
          let k = 0;
          while (k < dl) { mem[M_MIME_TEXT + k] = io[b_st + k]; k += 1; }
        }
        dl = utf8_in_place(M_MIME_TEXT, dl, cap, dl >= cap ? cs + UTF_CUT : cs);
        while (dl > 0 && (mem[M_MIME_TEXT + dl - 1] == 10 || mem[M_MIME_TEXT + dl - 1] == 13)) { dl -= 1; }
        st[PM_BODY_OFF] = M_MIME_TEXT;
        st[PM_BODY_LEN] = dl;
      }
    }
  }
  return 0;
}

// Validates spool containment and copies NUL-terminated absolute path into aux[AUX_STR..].
// Rejects empty/too-long paths, CR/LF/NUL, "..", and any path outside <data_dir>/attachments-spool/.
func resolve_spool_path_to_aux(p_sp) {
  let p_off = sp_off(p_sp);
  let p_len = sp_len(p_sp);
  if (p_len <= 0 || p_len > 3500) { return -1; }

  let i = 0;
  while (i < p_len) {
    let c = mem[p_off + i];
    if (c == 0 || c == 10 || c == 13) { return -2; }
    if (i + 1 < p_len && c == 46 && mem[p_off + i + 1] == 46) { return -2; }
    i += 1;
  }

  let ap = AUX_STR;
  if (mem[p_off] == 47) {
    let dd_len = st[ST_DD_LEN];
    if (p_len <= dd_len + 1 + K_SPOOL_REL.len) { return -3; }
    i = 0;
    while (i < dd_len) { if (mem[p_off + i] != mem[M_DATA_DIR + i]) { return -3; } i += 1; }
    if (mem[p_off + dd_len] != 47) { return -3; }
    if (!m_pfx_cd(p_off + dd_len + 1, p_len - dd_len - 1, K_SPOOL_REL.off, K_SPOOL_REL.len)) { return -3; }
    i = 0;
    while (i < p_len) { aux[ap + i] = mem[p_off + i]; i += 1; }
    ap += p_len;
  } else {
    if (p_len <= K_SPOOL_REL.len || !m_pfx_cd(p_off, p_len, K_SPOOL_REL.off, K_SPOOL_REL.len)) { return -3; }
    let dd_len = st[ST_DD_LEN];
    if (dd_len + 1 + p_len > 4090) { return -1; }
    i = 0;
    while (i < dd_len) { aux[ap + i] = mem[M_DATA_DIR + i]; i += 1; }
    ap += dd_len;
    aux[ap] = 47; ap += 1;
    i = 0;
    while (i < p_len) { aux[ap + i] = mem[p_off + i]; i += 1; }
    ap += p_len;
  }
  aux[ap] = 0;
  return ap - AUX_STR;
}

// Writes sanitized MIME type into smtp_body[pos..], scrubbing CR/LF/NUL/"/\/;/ctrl/space/non-ASCII -> '_'.
func write_sanitized_mime(m_sp, pos) {
  let ml = sp_len(m_sp);
  if (ml > 0) {
    let mo = sp_off(m_sp);
    let i = 0;
    while (i < ml) {
      let c = mem[mo + i];
      if (c <= 32 || c >= 127 || c == 34 || c == 92 || c == 59) { c = 95; }
      smtp_body[pos + i] = c;
      i += 1;
    }
    return pos + ml;
  }
  let i = 0;
  while (i < K_DEF_MIME.len) { smtp_body[pos + i] = cd[K_DEF_MIME.off + i]; i += 1; }
  return pos + K_DEF_MIME.len;
}

// Writes sanitized filename into smtp_body[pos..], scrubbing CR/LF/NUL/"/\/;/ctrl -> '_' (preserves UTF-8 >= 128).
func write_sanitized_fname(f_sp, pos) {
  let fl = sp_len(f_sp);
  if (fl > 0) {
    let fo = sp_off(f_sp);
    let i = 0;
    while (i < fl) {
      let c = mem[fo + i];
      if (c < 32 || c == 127 || c == 34 || c == 92 || c == 59) { c = 95; }
      smtp_body[pos + i] = c;
      i += 1;
    }
    return pos + fl;
  }
  let i = 0;
  while (i < K_DEF_FNAME.len) { smtp_body[pos + i] = cd[K_DEF_FNAME.off + i]; i += 1; }
  return pos + K_DEF_FNAME.len;
}

// RS #609: Outbound multipart/mixed builder supporting 1..16 attachments in ONE email.
// Reads attachment descriptors from OB_ATT_COUNT & OB_ATTS_BASE[0..count-1] in em.st.
// Fail-closed: validates every file (attachments-spool/ containment, no "..", O_NOFOLLOW, S_ISREG,
// total raw <= MAX_ATT_BYTES, total MIME body <= 25165824). Reuses M_DYNAMIC per file.
// Returns total smtp.body length (>0) on success, or <0 on any error.
export func build_multipart_outbound(text_off, text_len) {
  let att_cnt = st[OB_ATT_COUNT];
  if (att_cnt == 0 && sp_len(st[OB_ATT_PATH_SP]) > 0) {
    st[OB_ATTS_BASE + 0] = st[OB_ATT_PATH_SP];
    st[OB_ATTS_BASE + 1] = st[OB_ATT_FNAME_SP];
    st[OB_ATTS_BASE + 2] = st[OB_ATT_MIME_SP];
    att_cnt = 1;
  }
  if (att_cnt <= 0 || att_cnt > OB_ATTS_MAX) { return -1; }

  // Pass 1: Pre-validate all N files (containment, O_NOFOLLOW, S_ISREG) and total raw + MIME body cap
  let total_raw = 0;
  let est = text_len + 512;
  let idx = 0;
  while (idx < att_cnt) {
    let ab = OB_ATTS_BASE + idx * OB_ATTS_STRIDE;
    let abs_len = resolve_spool_path_to_aux(st[ab + 0]);
    if (abs_len < 0) { return abs_len; }

    let fd = c_open(@aux(AUX_STR, abs_len + 1), 0xA0000, 0);
    if (fd < 0) { return -4; }
    if (c_fstat(fd, @aux(AUX_STAT, 144)) != 0) { c_close(fd); return -5; }
    let mode = aux_ld32le(AUX_STAT + 24);
    let fsize = aux_ld64le(AUX_STAT + 48);
    c_close(fd);

    if ((mode & 0xF000) != 0x8000) { return -5; }
    if (fsize < 0 || fsize > MAX_ATT_BYTES) { return -6; }
    total_raw += fsize;
    if (total_raw > MAX_ATT_BYTES) { return -6; }

    let fl = sp_len(st[ab + 1]);
    if (fl <= 0) { fl = K_DEF_FNAME.len; }
    let ml = sp_len(st[ab + 2]);
    if (ml <= 0) { ml = K_DEF_MIME.len; }
    est += ((fsize / 3 + 2) * 4) + ((fsize / 57 + 4) * 2) + 512 + ml + fl * 2;
    if (est > 25165824) { return -9; }
    idx += 1;
  }

  // Generate random boundary & set top-level Content-Type
  c_getrandom(@aux(AUX_CRYPTO, 8), 8, 0);
  let bnd_off = 40000;
  let bp = bnd_off;
  let i = 0;
  while (i < K_MP_CT_PFX.len) { smtp_cfg[bp + i] = cd[K_MP_CT_PFX.off + i]; i += 1; }
  bp += K_MP_CT_PFX.len;
  i = 0;
  while (i < 8) {
    let b = aux[AUX_CRYPTO + i];
    smtp_cfg[bp] = cd[K_HEX.off + ((b >> 4) & 15)];
    smtp_cfg[bp + 1] = cd[K_HEX.off + (b & 15)];
    bp += 2;
    i += 1;
  }
  smtp_cfg[bp] = 34; bp += 1;
  smtp::set_content_type(bnd_off, bp - bnd_off);

  let btok_off = bnd_off + 27;
  let btok_len = K_MP_BND_PFX.len + 16;

  let bcur = region_len(smtp_body);
  if (bcur < est) { region_grow(smtp_body, est - bcur); }
  let body_cap = region_len(smtp_body);

  // Part 0: text/plain; charset=UTF-8
  let pos = 0;
  smtp_body[pos] = 45; smtp_body[pos + 1] = 45; pos += 2;
  i = 0; while (i < btok_len) { smtp_body[pos + i] = smtp_cfg[btok_off + i]; i += 1; } pos += btok_len;
  smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2;
  i = 0; while (i < K_MP_TXT_HDR.len) { smtp_body[pos + i] = cd[K_MP_TXT_HDR.off + i]; i += 1; } pos += K_MP_TXT_HDR.len;
  i = 0; while (i < text_len) { smtp_body[pos + i] = mem[text_off + i]; i += 1; } pos += text_len;
  smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2;

  // Pass 2: Read each file into reusable M_DYNAMIC (re-verifying O_NOFOLLOW/S_ISREG/bounds against TOCTOU) & base64-encode into smtp_body
  let pass2_raw = 0;
  idx = 0;
  while (idx < att_cnt) {
    let ab = OB_ATTS_BASE + idx * OB_ATTS_STRIDE;
    let abs_len = resolve_spool_path_to_aux(st[ab + 0]);
    if (abs_len < 0) { return abs_len; }

    let fd = c_open(@aux(AUX_STR, abs_len + 1), 0xA0000, 0);
    if (fd < 0) { return -4; }
    if (c_fstat(fd, @aux(AUX_STAT, 144)) != 0) { c_close(fd); return -5; }
    let mode = aux_ld32le(AUX_STAT + 24);
    if ((mode & 0xF000) != 0x8000) { c_close(fd); return -5; }
    let fsize = aux_ld64le(AUX_STAT + 48);
    if (fsize < 0 || fsize > MAX_ATT_BYTES || pass2_raw + fsize > MAX_ATT_BYTES) { c_close(fd); return -6; }
    pass2_raw += fsize;

    let f_sp = st[ab + 1];
    let m_sp = st[ab + 2];
    let fl = sp_len(f_sp) > 0 ? sp_len(f_sp) : K_DEF_FNAME.len;
    let ml = sp_len(m_sp) > 0 ? sp_len(m_sp) : K_DEF_MIME.len;
    let part_need = ((fsize / 3 + 2) * 4) + ((fsize / 57 + 4) * 2) + 256 + ml + fl * 2;
    if (pos + part_need + btok_len + 16 > 25165824) { c_close(fd); return -9; }
    if (pos + part_need + btok_len + 16 > body_cap) {
      let grow_to = pos + part_need + btok_len + 16;
      region_grow(smtp_body, grow_to - body_cap);
      body_cap = region_len(smtp_body);
    }

    if (em_ensure_mem(M_DYNAMIC + fsize + 64) < 0) { c_close(fd); return -7; }
    let got = 0;
    while (got < fsize) {
      let rem = fsize - got;
      if (rem > 65536) { rem = 65536; }
      let r = c_read(fd, @mem(M_DYNAMIC + got, rem), rem);
      if (r <= 0) { break; }
      got += r;
    }
    c_close(fd);
    if (got != fsize) { return -8; }

    smtp_body[pos] = 45; smtp_body[pos + 1] = 45; pos += 2;
    i = 0; while (i < btok_len) { smtp_body[pos + i] = smtp_cfg[btok_off + i]; i += 1; } pos += btok_len;
    smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2;
    i = 0; while (i < K_MP_ATT_1.len) { smtp_body[pos + i] = cd[K_MP_ATT_1.off + i]; i += 1; } pos += K_MP_ATT_1.len;
    pos = write_sanitized_mime(m_sp, pos);
    i = 0; while (i < K_MP_ATT_2.len) { smtp_body[pos + i] = cd[K_MP_ATT_2.off + i]; i += 1; } pos += K_MP_ATT_2.len;
    pos = write_sanitized_fname(f_sp, pos);
    i = 0; while (i < K_MP_ATT_3.len) { smtp_body[pos + i] = cd[K_MP_ATT_3.off + i]; i += 1; } pos += K_MP_ATT_3.len;
    pos = write_sanitized_fname(f_sp, pos);
    i = 0; while (i < K_MP_ATT_4.len) { smtp_body[pos + i] = cd[K_MP_ATT_4.off + i]; i += 1; } pos += K_MP_ATT_4.len;

    let si = 0;
    let col = 0;
    while (si < fsize) {
      let b0 = mem[M_DYNAMIC + si];
      let b1 = (si + 1 < fsize) ? mem[M_DYNAMIC + si + 1] : 0;
      let b2 = (si + 2 < fsize) ? mem[M_DYNAMIC + si + 2] : 0;
      let rem = fsize - si;
      smtp_body[pos] = cd[K_B64_ALPHA.off + ((b0 >> 2) & 63)];
      smtp_body[pos + 1] = cd[K_B64_ALPHA.off + (((b0 & 3) << 4) | ((b1 >> 4) & 15))];
      smtp_body[pos + 2] = rem >= 2 ? cd[K_B64_ALPHA.off + (((b1 & 15) << 2) | ((b2 >> 6) & 3))] : 61;
      smtp_body[pos + 3] = rem >= 3 ? cd[K_B64_ALPHA.off + (b2 & 63)] : 61;
      pos += 4;
      col += 4;
      if (col >= 76) {
        smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2;
        col = 0;
      }
      si += 3;
    }
    if (col > 0) { smtp_body[pos] = 13; smtp_body[pos + 1] = 10; pos += 2; }
    idx += 1;
  }

  // Closing boundary
  smtp_body[pos] = 45; smtp_body[pos + 1] = 45; pos += 2;
  i = 0; while (i < btok_len) { smtp_body[pos + i] = smtp_cfg[btok_off + i]; i += 1; } pos += btok_len;
  smtp_body[pos] = 45; smtp_body[pos + 1] = 45; smtp_body[pos + 2] = 13; smtp_body[pos + 3] = 10; pos += 4;
  return pos;
}
