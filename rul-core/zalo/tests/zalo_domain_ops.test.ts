import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const ZALO_DOMAIN_RLS = resolve(REPO_ROOT, "rul-core/zalo/zalo_domain_ops.rls");
const CONV_SCHEMA_SQL = resolve(REPO_ROOT, "crates/rustsale-core/src/conversation/schema.sql");

function resolveRulBin(): string {
  if (process.env.RUL_BIN && existsSync(process.env.RUL_BIN)) {
    return process.env.RUL_BIN;
  }
  const fromPath = Bun.which("rul");
  if (fromPath) return fromPath;
  const fromCargo = join(homedir(), ".cargo", "bin", "rul");
  if (existsSync(fromCargo)) return fromCargo;
  throw new Error("rul compiler binary not found (set RUL_BIN or add rul to PATH)");
}

function resolveStdlibDir(): string {
  const candidates = [
    process.env.RUL_STDLIB_DIR,
    resolve(REPO_ROOT, "../rul/stdlib"),
    resolve(REPO_ROOT, "../../rul/stdlib"),
    join(homedir(), "Project", "rul", "stdlib"),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (existsSync(join(dir, "json_tape.rls"))) return dir;
  }
  throw new Error("Rul stdlib directory (json_tape.rls) not found (set RUL_STDLIB_DIR)");
}

class RlsFunc {
  fid: number;
  name: string;
  params: string[];
  effect: string;
  exported: boolean;
  locals: string[];
  body: string[] = [];
  constructor(fid: number, name: string, params: string[], effect: string, exported = false) {
    this.fid = fid;
    this.name = name;
    this.params = params;
    this.effect = effect;
    this.exported = exported;
    this.locals = [...params];
  }
  local(name: string): number {
    let idx = this.locals.indexOf(name);
    if (idx === -1) {
      idx = this.locals.length;
      this.locals.push(name);
    }
    return idx;
  }
  emit(line: string) {
    this.body.push(line);
  }
}

class RlsModule {
  cap: string;
  consts: Array<[string, string]> = [];
  regions: Array<["export" | "import", string, number, number, number, string]> = [];
  ffis: Array<[number, string, string, string, string]> = [];
  importFuncs: Array<[string, number, number, string]> = [];
  funcs: RlsFunc[] = [];
  strings: Array<[string, Buffer]> = [];
  entryFid: number | null = null;

  constructor(cap: string) {
    this.cap = cap;
  }
  const(name: string, val: string) {
    this.consts.push([name, val]);
  }
  exportRegion(name: string, slot: number, lo: number, hi: number, witness: string) {
    this.regions.push(["export", name, slot, lo, hi, witness]);
  }
  importRegion(name: string, slot: number, lo: number, hi: number, witness: string) {
    this.regions.push(["import", name, slot, lo, hi, witness]);
  }
  addFfi(idx: number, lib: string, sym: string, params: string, ret: string) {
    this.ffis.push([idx, lib, sym, params, ret]);
  }
  importFunc(name: string, nparams: number, effect: string): number {
    const fid = this.importFuncs.length;
    this.importFuncs.push([name, fid, nparams, effect]);
    return fid;
  }
  defineFunc(name: string, params: string[], effect: string, exported = false): RlsFunc {
    const fid = this.importFuncs.length + this.funcs.length;
    const fn = new RlsFunc(fid, name, params, effect, exported);
    this.funcs.push(fn);
    return fn;
  }
  s(name: string, text: string): string {
    this.strings.push([name, Buffer.from(text, "utf8")]);
    return name;
  }

  private renderFunc(fn: RlsFunc): string[] {
    const out: string[] = [];
    const pfx = `$f${fn.fid}_`;
    const mangleLine = (line: string): string =>
      line.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => `${pfx}${name}`);
    out.push(`# func ${fn.fid}: ${fn.name}`);
    out.push(`$fn_${fn.fid} = Func ${fn.fid}`);
    for (let i = 0; i < fn.locals.length; i++) {
      out.push(`local %${fn.locals[i]} = ${i}`);
    }
    for (const raw of fn.body) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      out.push(mangleLine(raw));
    }
    return out;
  }

  render(): string {
    const lines: string[] = [];
    lines.push(`cap ${this.cap}`);
    lines.push("default fg=1 pol=simd");
    lines.push("");
    for (const [k, v] of this.consts) lines.push(`const ${k} = ${v}`);
    if (this.consts.length) lines.push("");
    for (const [dir, name, slot] of this.regions) lines.push(`${dir} region ${name} ${slot}`);
    if (this.regions.length) lines.push("");
    for (const [name, fid] of this.importFuncs) lines.push(`import func ${name} ${fid}`);
    for (const f of this.funcs) {
      if (f.exported) lines.push(`export func ${f.name} ${f.fid}`);
    }
    if (this.importFuncs.length || this.funcs.some((f) => f.exported)) lines.push("");
    for (const [idx, lib, sym, params, ret] of this.ffis) {
      lines.push(`ffi ${idx} lib="${lib}" sym="${sym}" params=${params} ret=${ret}`);
    }
    if (this.ffis.length) lines.push("");

    let pid = 1;
    for (const [, , slot, lo, hi, wit] of this.regions) {
      lines.push(`proof ${pid++} rule=region_decl target=${slot} lo=${lo} hi=${hi} witness=${wit}`);
    }
    for (const [name, , np] of this.importFuncs) {
      const hi = np === 0 ? "0" : Array(np).fill("i64").join(",");
      lines.push(`proof ${pid++} rule=func_sig target=${name} lo=${np} hi=${hi} witness=i64`);
    }
    for (const f of this.funcs) {
      const np = f.params.length;
      const hi = np === 0 ? "0" : Array(np).fill("i64").join(",");
      lines.push(`proof ${pid++} rule=func_sig target=${f.fid} lo=${np} hi=${hi} witness=i64`);
    }
    const fmtEff = (target: string | number, eff: string) => {
      if (eff === "none") return `proof ${pid++} rule=func_region_effect func=${target} slot=none pre=owned post=owned`;
      if (/^\d+$/.test(eff)) return `proof ${pid++} rule=func_region_effect func=${target} slot=${eff} pre=owned post=owned`;
      return `proof ${pid++} rule=func_region_effect func=${target} slots=${eff} pre=owned post=owned`;
    };
    for (const [name, , , eff] of this.importFuncs) lines.push(fmtEff(name, eff));
    for (const f of this.funcs) lines.push(fmtEff(f.fid, f.effect));
    lines.push("");

    if (this.strings.length > 0) {
      lines.push("data seg 0 {");
      for (const [nm, buf] of this.strings) {
        lines.push(`  ${nm} = hex "${buf.toString("hex")}"`);
      }
      lines.push("}");
      lines.push("");
    }

    for (const f of this.funcs) {
      lines.push(...this.renderFunc(f));
      lines.push("");
    }
    return lines.join("\n") + "\n";
  }
}

function buildStubDepsRls(): string {
  const m = new RlsModule("NONE");
  m.exportRegion("zcac.in", 0, 0, 16777216, "u8:plain");
  m.exportRegion("zcac.out", 1, 0, 33554432, "u8:plain");
  m.exportRegion("zcac.key", 2, 0, 512, "u8:plain");
  m.exportRegion("zcac.meta", 3, 0, 64, "i64:plain");
  m.exportRegion("zcactx.buf", 4, 0, 524288, "u8:plain");
  m.exportRegion("zcactx.idx", 5, 0, 2048, "i64:plain");
  m.exportRegion("zcah.req", 6, 0, 33554432, "u8:plain");
  m.exportRegion("zcah.resp", 7, 0, 33554432, "u8:plain");
  m.exportRegion("zcah.meta", 8, 0, 128, "i64:plain");
  m.exportRegion("zcaapi.in", 9, 0, 16777216, "u8:plain");
  m.exportRegion("zcaapi.out", 10, 0, 16777216, "u8:plain");
  m.exportRegion("zcaapi.meta", 11, 0, 64, "i64:plain");
  const fn = m.defineFunc("zca_stubs::init", [], "0..=11", true);
  fn.emit("_ = RegionNew u8x1 0 16777216");
  fn.emit("_ = RegionNew u8x1 1 33554432");
  fn.emit("_ = RegionNew u8x1 2 512");
  fn.emit("_ = RegionNew i64x1 3 64");
  fn.emit("_ = RegionNew u8x1 4 524288");
  fn.emit("_ = RegionNew i64x1 5 2048");
  fn.emit("_ = RegionNew u8x1 6 33554432");
  fn.emit("_ = RegionNew u8x1 7 33554432");
  fn.emit("_ = RegionNew i64x1 8 128");
  fn.emit("_ = RegionNew u8x1 9 16777216");
  fn.emit("_ = RegionNew u8x1 10 16777216");
  fn.emit("_ = RegionNew i64x1 11 64");
  fn.emit("End 0");
  return m.render();
}

function buildStubZdbRls(): string {
  const m = new RlsModule("FS_READ|FS_WRITE|DIVERGE|FFI");
  m.s("SQL_ACC_ID", "SELECT id FROM channel_accounts WHERE id=? AND connection_status='connected' LIMIT 1\0");
  m.s("SQL_ACC_DEF", "SELECT id FROM channel_accounts WHERE connection_status='connected' ORDER BY id ASC LIMIT 1\0");
  m.s("SQL_ACC_IMEI", "SELECT id FROM channel_accounts WHERE provider_account_key=? AND connection_status='connected' LIMIT 1\0");
  m.const("PATH_OFF", "400000");
  m.const("SQL_OFF", "410000");
  m.const("IDX_DB", "100");
  m.const("IDX_ACC", "101");
  m.const("IDX_STMT", "102");

  m.importRegion("zcactx.buf", 0, 0, 524288, "u8:plain");
  m.importRegion("zcactx.idx", 1, 0, 2048, "i64:plain");

  m.addFfi(0, "libsqlite3.so.0", "sqlite3_open", "ptr_nul,ptr_mut", "i64");
  m.addFfi(1, "libsqlite3.so.0", "sqlite3_prepare_v2", "i64,ptr_ro,i64,ptr_mut,i64", "i64");
  m.addFfi(2, "libsqlite3.so.0", "sqlite3_bind_int64", "i64,i64,i64", "i64");
  m.addFfi(3, "libsqlite3.so.0", "sqlite3_bind_text", "i64,i64,ptr_ro,i64,i64", "i64");
  m.addFfi(4, "libsqlite3.so.0", "sqlite3_step", "i64", "i64");
  m.addFfi(5, "libsqlite3.so.0", "sqlite3_column_int64", "i64,i64", "i64");
  m.addFfi(6, "libsqlite3.so.0", "sqlite3_finalize", "i64", "i64");

  const fOpen = m.defineFunc("zdb::open_path", ["plen"], "0,1", true);
  fOpen.emit("RegionStore i64x1 1 IDX_DB 0");
  fOpen.emit("$po = ConstI64 PATH_OFF");
  fOpen.emit("$pl = Add %plen 1");
  fOpen.emit("$dbo = ConstI64 IDX_DB");
  fOpen.emit("$dbl = ConstI64 1");
  fOpen.emit("RegionLease u8x1 0");
  fOpen.emit("$p_path = FfiBuf i64x1 a=0 b=ptr_nul c=$po d=$pl");
  fOpen.emit("$p_db = FfiBuf i64x1 a=1 b=ptr_mut c=$dbo d=$dbl");
  fOpen.emit("$rc = FfiCall i64x1 a=0 b=$p_path c=$p_db d=none");
  fOpen.emit("RegionEndLease u8x1 0");
  fOpen.emit("End $rc");

  const fGet = m.defineFunc("zdb::get_handle", [], "0,1", true);
  fGet.emit("$db = RegionLoad i64x1 1 IDX_DB");
  fGet.emit("End $db");

  const fPrep = m.defineFunc("zdb_prep", ["so", "sl"], "0,1", false);
  fPrep.local("i");
  fPrep.emit("%i = 0");
  fPrep.emit("Block");
  fPrep.emit("  Loop");
  fPrep.emit("    $lt = CmpLt %i %sl");
  fPrep.emit("    $dn = MaskNot $lt");
  fPrep.emit("    BrIf $dn 1");
  fPrep.emit("    $si = Add %so %i");
  fPrep.emit("    $b = ConstDataLoad u8x1 0 $si");
  fPrep.emit("    $di = Add SQL_OFF %i");
  fPrep.emit("    RegionStore u8x1 0 $di $b");
  fPrep.emit("    %i = Add %i 1");
  fPrep.emit("    Br 0");
  fPrep.emit("  End");
  fPrep.emit("End");
  fPrep.emit("RegionStore i64x1 1 IDX_STMT 0");
  fPrep.emit("$db = RegionLoad i64x1 1 IDX_DB");
  fPrep.emit("$qo = ConstI64 SQL_OFF");
  fPrep.emit("$ql = Add %sl 0");
  fPrep.emit("$qlen = Sub %sl 1");
  fPrep.emit("$sto = ConstI64 IDX_STMT");
  fPrep.emit("$stl = ConstI64 1");
  fPrep.emit("$z0 = ConstI64 0");
  fPrep.emit("RegionLease u8x1 0");
  fPrep.emit("$p_q = FfiBuf i64x1 a=0 b=ptr_ro c=$qo d=$ql");
  fPrep.emit("$p_st = FfiBuf i64x1 a=1 b=ptr_mut c=$sto d=$stl");
  fPrep.emit("$ca = CallArg i64x1 proof=1 a=$p_st b=$z0 c=none");
  fPrep.emit("$rc = FfiCall i64x1 a=1 b=$db c=$p_q d=$qlen");
  fPrep.emit("RegionEndLease u8x1 0");
  fPrep.emit("$is0 = CmpEq $rc 0");
  fPrep.emit("If $is0");
  fPrep.emit("  $stmt = RegionLoad i64x1 1 IDX_STMT");
  fPrep.emit("  Return $stmt");
  fPrep.emit("End");
  fPrep.emit("End 0");

  const fAcc = m.defineFunc("zdb::load_account_into_zcactx", ["req"], "0,1", true);
  fAcc.local("st");
  fAcc.local("aid");
  fAcc.emit("$has = CmpGt %req 0");
  fAcc.emit("If $has");
  fAcc.emit(`  %st = Call ${fPrep.fid}(SQL_ACC_ID.off, SQL_ACC_ID.len)`);
  fAcc.emit("Else");
  fAcc.emit(`  %st = Call ${fPrep.fid}(SQL_ACC_DEF.off, SQL_ACC_DEF.len)`);
  fAcc.emit("End");
  fAcc.emit("$ok = CmpGt %st 0");
  fAcc.emit("$bad = MaskNot $ok");
  fAcc.emit("If $bad");
  fAcc.emit("  Return -301");
  fAcc.emit("End");
  fAcc.emit("If $has");
  fAcc.emit("  $s0 = Add %st 0");
  fAcc.emit("  $i1 = ConstI64 1");
  fAcc.emit("  $v0 = Add %req 0");
  fAcc.emit("  _ = FfiCall i64x1 a=2 b=$s0 c=$i1 d=$v0");
  fAcc.emit("End");
  fAcc.emit("$s1 = Add %st 0");
  fAcc.emit("$sr = FfiCall i64x1 a=4 b=$s1 c=none d=none");
  fAcc.emit("$is_row = CmpEq $sr 100");
  fAcc.emit("If $is_row");
  fAcc.emit("  $s2 = Add %st 0");
  fAcc.emit("  $c0 = ConstI64 0");
  fAcc.emit("  %aid = FfiCall i64x1 a=5 b=$s2 c=$c0 d=none");
  fAcc.emit("  RegionStore i64x1 1 IDX_ACC %aid");
  fAcc.emit("Else");
  fAcc.emit("  %aid = -301");
  fAcc.emit("End");
  fAcc.emit("$s3 = Add %st 0");
  fAcc.emit("_ = FfiCall i64x1 a=6 b=$s3 c=none d=none");
  fAcc.emit("End %aid");

  const fImei = m.defineFunc("zdb::load_imei_into_zcactx", ["sp"], "0,1", true);
  fImei.local("st");
  fImei.local("aid");
  fImei.emit("$io1 = ShrU %sp 32");
  fImei.emit("$io = BitAnd $io1 0xFFFFFFFF");
  fImei.emit("$il = BitAnd %sp 0xFFFFFFFF");
  fImei.emit("$lt1 = CmpLt $il 1");
  fImei.emit("If $lt1");
  fImei.emit("  Return -301");
  fImei.emit("End");
  fImei.emit(`%st = Call ${fPrep.fid}(SQL_ACC_IMEI.off, SQL_ACC_IMEI.len)`);
  fImei.emit("$ok = CmpGt %st 0");
  fImei.emit("$bad = MaskNot $ok");
  fImei.emit("If $bad");
  fImei.emit("  Return -301");
  fImei.emit("End");
  fImei.emit("$s0 = Add %st 0");
  fImei.emit("$i1 = ConstI64 1");
  fImei.emit("$tr = ConstI64 -1");
  fImei.emit("RegionLease u8x1 0");
  fImei.emit("$p_im = FfiBuf i64x1 a=0 b=ptr_ro c=$io d=$il");
  fImei.emit("$ca = CallArg i64x1 proof=1 a=$il b=$tr c=none");
  fImei.emit("_ = FfiCall i64x1 a=3 b=$s0 c=$i1 d=$p_im");
  fImei.emit("RegionEndLease u8x1 0");
  fImei.emit("$s1 = Add %st 0");
  fImei.emit("$sr = FfiCall i64x1 a=4 b=$s1 c=none d=none");
  fImei.emit("$is_row = CmpEq $sr 100");
  fImei.emit("If $is_row");
  fImei.emit("  $s2 = Add %st 0");
  fImei.emit("  $c0 = ConstI64 0");
  fImei.emit("  %aid = FfiCall i64x1 a=5 b=$s2 c=$c0 d=none");
  fImei.emit("  RegionStore i64x1 1 IDX_ACC %aid");
  fImei.emit("Else");
  fImei.emit("  %aid = -301");
  fImei.emit("End");
  fImei.emit("$s3 = Add %st 0");
  fImei.emit("_ = FfiCall i64x1 a=6 b=$s3 c=none d=none");
  fImei.emit("End %aid");

  return m.render();
}

function buildStubZcaApiRls(): string {
  const m = new RlsModule("NET|DIVERGE");
  m.s("H_POST", "POST /dispatch HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nX-Zca-Op: ");
  m.s("H_ACC", "\r\nX-Zca-Acc: ");
  m.s("H_CLEN", "\r\nContent-Length: ");
  m.s("H_END", "\r\n\r\n");
  m.const("REQ_OFF", "64");
  m.const("IDX_ACC", "101");
  m.const("META_PORT", "60");

  m.importRegion("json.src", 0, 0, 4194304, "u8:plain");
  m.importRegion("json.tape", 1, 0, 4194304, "i64:plain");
  m.importRegion("json.stack", 2, 0, 256, "i64:plain");
  m.importRegion("json.out", 3, 0, 4194304, "u8:plain");
  m.importRegion("zcac.in", 4, 0, 16777216, "u8:plain");
  m.importRegion("zcac.out", 5, 0, 33554432, "u8:plain");
  m.importRegion("zcac.key", 6, 0, 512, "u8:plain");
  m.importRegion("zcac.meta", 7, 0, 64, "i64:plain");
  m.importRegion("zcactx.buf", 8, 0, 524288, "u8:plain");
  m.importRegion("zcactx.idx", 9, 0, 2048, "i64:plain");
  m.importRegion("zcah.req", 10, 0, 33554432, "u8:plain");
  m.importRegion("zcah.resp", 11, 0, 33554432, "u8:plain");
  m.importRegion("zcah.meta", 12, 0, 128, "i64:plain");
  m.importRegion("zcaapi.in", 13, 0, 16777216, "u8:plain");
  m.importRegion("zcaapi.out", 14, 0, 16777216, "u8:plain");
  m.importRegion("zcaapi.meta", 15, 0, 64, "i64:plain");

  const fPort = m.defineFunc("zcaapi::set_port", ["p"], "15", true);
  fPort.emit("RegionStore i64x1 15 META_PORT %p");
  fPort.emit("End 0");

  const fSeg = m.defineFunc("req_seg", ["cur", "so", "sl"], "10", false);
  fSeg.local("i");
  fSeg.emit("%i = 0");
  fSeg.emit("Block");
  fSeg.emit("  Loop");
  fSeg.emit("    $lt = CmpLt %i %sl");
  fSeg.emit("    $dn = MaskNot $lt");
  fSeg.emit("    BrIf $dn 1");
  fSeg.emit("    $si = Add %so %i");
  fSeg.emit("    $b = ConstDataLoad u8x1 0 $si");
  fSeg.emit("    $di = Add %cur %i");
  fSeg.emit("    RegionStore u8x1 10 $di $b");
  fSeg.emit("    %i = Add %i 1");
  fSeg.emit("    Br 0");
  fSeg.emit("  End");
  fSeg.emit("End");
  fSeg.emit("$nc = Add %cur %sl");
  fSeg.emit("End $nc");

  const fNum = m.defineFunc("req_i64", ["cur", "val"], "10", false);
  fNum.local("v");
  fNum.local("st");
  fNum.local("lo");
  fNum.local("hi");
  fNum.emit("%v = %val");
  fNum.emit("$z = CmpEq %v 0");
  fNum.emit("If $z");
  fNum.emit("  $b48 = Cast u8x1 48");
  fNum.emit("  RegionStore u8x1 10 %cur $b48");
  fNum.emit("  $n1 = Add %cur 1");
  fNum.emit("  Return $n1");
  fNum.emit("End");
  fNum.emit("%st = %cur");
  fNum.emit("Block");
  fNum.emit("  Loop");
  fNum.emit("    $gt = CmpGt %v 0");
  fNum.emit("    $dn = MaskNot $gt");
  fNum.emit("    BrIf $dn 1");
  fNum.emit("    $d = Rem %v 10");
  fNum.emit("    $ch = Add $d 48");
  fNum.emit("    $bu = Cast u8x1 $ch");
  fNum.emit("    RegionStore u8x1 10 %cur $bu");
  fNum.emit("    %cur = Add %cur 1");
  fNum.emit("    %v = Div %v 10");
  fNum.emit("    Br 0");
  fNum.emit("  End");
  fNum.emit("End");
  fNum.emit("%lo = %st");
  fNum.emit("%hi = Sub %cur 1");
  fNum.emit("Block");
  fNum.emit("  Loop");
  fNum.emit("    $lt = CmpLt %lo %hi");
  fNum.emit("    $dn2 = MaskNot $lt");
  fNum.emit("    BrIf $dn2 1");
  fNum.emit("    $a = RegionLoad u8x1 10 %lo");
  fNum.emit("    $b = RegionLoad u8x1 10 %hi");
  fNum.emit("    RegionStore u8x1 10 %lo $b");
  fNum.emit("    RegionStore u8x1 10 %hi $a");
  fNum.emit("    %lo = Add %lo 1");
  fNum.emit("    %hi = Sub %hi 1");
  fNum.emit("    Br 0");
  fNum.emit("  End");
  fNum.emit("End");
  fNum.emit("End %cur");

  const fDisp = m.defineFunc("zcaapi::dispatch", ["op_sp", "ar_sp", "out_off"], "0..=15", true);
  for (const l of ["cur", "i", "fd", "sent", "rlen", "hdr_end", "blen", "status"]) fDisp.local(l);
  fDisp.emit("$oo1 = ShrU %op_sp 32");
  fDisp.emit("$op_off = BitAnd $oo1 0xFFFFFFFF");
  fDisp.emit("$op_len = BitAnd %op_sp 0xFFFFFFFF");
  fDisp.emit("$ao1 = ShrU %ar_sp 32");
  fDisp.emit("$ar_off = BitAnd $ao1 0xFFFFFFFF");
  fDisp.emit("$ar_len = BitAnd %ar_sp 0xFFFFFFFF");

  fDisp.emit("$port = RegionLoad i64x1 15 META_PORT");
  fDisp.emit("$b2 = Cast u8x1 2");
  fDisp.emit("$b0 = Cast u8x1 0");
  fDisp.emit("$phi = ShrU $port 8");
  fDisp.emit("$bphi = Cast u8x1 $phi");
  fDisp.emit("$bplo = Cast u8x1 $port");
  fDisp.emit("$b127 = Cast u8x1 127");
  fDisp.emit("$b1 = Cast u8x1 1");
  fDisp.emit("RegionStore u8x1 10 0 $b2");
  fDisp.emit("RegionStore u8x1 10 1 $b0");
  fDisp.emit("RegionStore u8x1 10 2 $bphi");
  fDisp.emit("RegionStore u8x1 10 3 $bplo");
  fDisp.emit("RegionStore u8x1 10 4 $b127");
  fDisp.emit("RegionStore u8x1 10 5 $b0");
  fDisp.emit("RegionStore u8x1 10 6 $b0");
  fDisp.emit("RegionStore u8x1 10 7 $b1");
  for (let k = 8; k < 16; k++) fDisp.emit(`RegionStore u8x1 10 ${k} $b0`);

  fDisp.emit("%cur = REQ_OFF");
  fDisp.emit(`%cur = Call ${fSeg.fid}(%cur, H_POST.off, H_POST.len)`);
  fDisp.emit("%i = 0");
  fDisp.emit("Block");
  fDisp.emit("  Loop");
  fDisp.emit("    $lt = CmpLt %i $op_len");
  fDisp.emit("    $dn = MaskNot $lt");
  fDisp.emit("    BrIf $dn 1");
  fDisp.emit("    $si = Add $op_off %i");
  fDisp.emit("    $ch = RegionLoad u8x1 13 $si");
  fDisp.emit("    RegionStore u8x1 10 %cur $ch");
  fDisp.emit("    %cur = Add %cur 1");
  fDisp.emit("    %i = Add %i 1");
  fDisp.emit("    Br 0");
  fDisp.emit("  End");
  fDisp.emit("End");
  fDisp.emit(`%cur = Call ${fSeg.fid}(%cur, H_ACC.off, H_ACC.len)`);
  fDisp.emit("$acc = RegionLoad i64x1 9 IDX_ACC");
  fDisp.emit(`%cur = Call ${fNum.fid}(%cur, $acc)`);
  fDisp.emit(`%cur = Call ${fSeg.fid}(%cur, H_CLEN.off, H_CLEN.len)`);
  fDisp.emit(`%cur = Call ${fNum.fid}(%cur, $ar_len)`);
  fDisp.emit(`%cur = Call ${fSeg.fid}(%cur, H_END.off, H_END.len)`);
  fDisp.emit("%i = 0");
  fDisp.emit("Block");
  fDisp.emit("  Loop");
  fDisp.emit("    $lt2 = CmpLt %i $ar_len");
  fDisp.emit("    $dn2 = MaskNot $lt2");
  fDisp.emit("    BrIf $dn2 1");
  fDisp.emit("    $si2 = Add $ar_off %i");
  fDisp.emit("    $ch2 = RegionLoad u8x1 13 $si2");
  fDisp.emit("    RegionStore u8x1 10 %cur $ch2");
  fDisp.emit("    %cur = Add %cur 1");
  fDisp.emit("    %i = Add %i 1");
  fDisp.emit("    Br 0");
  fDisp.emit("  End");
  fDisp.emit("End");
  fDisp.emit("$req_len = Sub %cur REQ_OFF");

  fDisp.emit("$af2 = ConstI64 2");
  fDisp.emit("$st1 = ConstI64 1");
  fDisp.emit("$z0 = ConstI64 0");
  fDisp.emit("%fd = SysSocket i64x1 a=$af2 b=$st1 c=$z0");
  fDisp.emit("$fbad = CmpLt %fd 0");
  fDisp.emit("If $fbad");
  fDisp.emit("  Return -9");
  fDisp.emit("End");
  fDisp.emit("$fd_v = Add %fd 0");
  fDisp.emit("$al16 = ConstI64 16");
  fDisp.emit("$crc = SysConnect i64x1 a=$fd_v b=10 c=$z0 d=$al16");
  fDisp.emit("$cbad = CmpLt $crc 0");
  fDisp.emit("If $cbad");
  fDisp.emit("  _ = SysClose %fd");
  fDisp.emit("  Return -9");
  fDisp.emit("End");

  fDisp.emit("%sent = 0");
  fDisp.emit("Block");
  fDisp.emit("  Loop");
  fDisp.emit("    $ltw = CmpLt %sent $req_len");
  fDisp.emit("    $dnw = MaskNot $ltw");
  fDisp.emit("    BrIf $dnw 1");
  fDisp.emit("    $fdw = Add %fd 0");
  fDisp.emit("    $wo = Add REQ_OFF %sent");
  fDisp.emit("    $wl = Sub $req_len %sent");
  fDisp.emit("    $wn = SysWrite i64x1 a=$fdw b=10 c=$wo d=$wl");
  fDisp.emit("    $wbad = CmpLt $wn 1");
  fDisp.emit("    If $wbad");
  fDisp.emit("      _ = SysClose %fd");
  fDisp.emit("      Return -9");
  fDisp.emit("    End");
  fDisp.emit("    %sent = Add %sent $wn");
  fDisp.emit("    Br 0");
  fDisp.emit("  End");
  fDisp.emit("End");

  fDisp.emit("%rlen = 0");
  fDisp.emit("Block");
  fDisp.emit("  Loop");
  fDisp.emit("    $fdr = Add %fd 0");
  fDisp.emit("    $ro = Add %rlen 0");
  fDisp.emit("    $rl = Sub 1048576 %rlen");
  fDisp.emit("    $rn = SysRead i64x1 a=$fdr b=11 c=$ro d=$rl");
  fDisp.emit("    $rdn = CmpLt $rn 1");
  fDisp.emit("    BrIf $rdn 1");
  fDisp.emit("    %rlen = Add %rlen $rn");
  fDisp.emit("    Br 0");
  fDisp.emit("  End");
  fDisp.emit("End");
  fDisp.emit("_ = SysClose %fd");

  fDisp.emit("$too_short = CmpLt %rlen 16");
  fDisp.emit("If $too_short");
  fDisp.emit("  Return -9");
  fDisp.emit("End");
  fDisp.emit("$d0u = RegionLoad u8x1 11 9");
  fDisp.emit("$d1u = RegionLoad u8x1 11 10");
  fDisp.emit("$d2u = RegionLoad u8x1 11 11");
  fDisp.emit("$d0i = Cast $d0u");
  fDisp.emit("$d1i = Cast $d1u");
  fDisp.emit("$d2i = Cast $d2u");
  fDisp.emit("$d0 = Sub $d0i 48");
  fDisp.emit("$d1 = Sub $d1i 48");
  fDisp.emit("$d2 = Sub $d2i 48");
  fDisp.emit("$s100 = Mul $d0 100");
  fDisp.emit("$s10 = Mul $d1 10");
  fDisp.emit("$st_a = Add $s100 $s10");
  fDisp.emit("%status = Add $st_a $d2");

  fDisp.emit("%hdr_end = -1");
  fDisp.emit("%i = 0");
  fDisp.emit("$lim = Sub %rlen 3");
  fDisp.emit("Block");
  fDisp.emit("  Loop");
  fDisp.emit("    $lth = CmpLt %i $lim");
  fDisp.emit("    $dnh = MaskNot $lth");
  fDisp.emit("    BrIf $dnh 1");
  fDisp.emit("    $c0u = RegionLoad u8x1 11 %i");
  fDisp.emit("    $i1 = Add %i 1");
  fDisp.emit("    $c1u = RegionLoad u8x1 11 $i1");
  fDisp.emit("    $i2 = Add %i 2");
  fDisp.emit("    $c2u = RegionLoad u8x1 11 $i2");
  fDisp.emit("    $i3 = Add %i 3");
  fDisp.emit("    $c3u = RegionLoad u8x1 11 $i3");
  fDisp.emit("    $c0 = Cast $c0u");
  fDisp.emit("    $c1 = Cast $c1u");
  fDisp.emit("    $c2 = Cast $c2u");
  fDisp.emit("    $c3 = Cast $c3u");
  fDisp.emit("    $m0 = CmpEq $c0 13");
  fDisp.emit("    $m1 = CmpEq $c1 10");
  fDisp.emit("    $m2 = CmpEq $c2 13");
  fDisp.emit("    $m3 = CmpEq $c3 10");
  fDisp.emit("    $m01 = MaskAnd $m0 $m1");
  fDisp.emit("    $m23 = MaskAnd $m2 $m3");
  fDisp.emit("    $mall = MaskAnd $m01 $m23");
  fDisp.emit("    If $mall");
  fDisp.emit("      %hdr_end = Add %i 4");
  fDisp.emit("      Br 2");
  fDisp.emit("    End");
  fDisp.emit("    %i = Add %i 1");
  fDisp.emit("    Br 0");
  fDisp.emit("  End");
  fDisp.emit("End");
  fDisp.emit("$no_hdr = CmpLt %hdr_end 0");
  fDisp.emit("If $no_hdr");
  fDisp.emit("  Return -9");
  fDisp.emit("End");
  fDisp.emit("$is401 = CmpEq %status 401");
  fDisp.emit("If $is401");
  fDisp.emit("  Return -2");
  fDisp.emit("End");
  fDisp.emit("$is200 = CmpEq %status 200");
  fDisp.emit("$not200 = MaskNot $is200");
  fDisp.emit("If $not200");
  fDisp.emit("  Return -9");
  fDisp.emit("End");

  fDisp.emit("%blen = Sub %rlen %hdr_end");
  fDisp.emit("%i = 0");
  fDisp.emit("Block");
  fDisp.emit("  Loop");
  fDisp.emit("    $ltb = CmpLt %i %blen");
  fDisp.emit("    $dnb = MaskNot $ltb");
  fDisp.emit("    BrIf $dnb 1");
  fDisp.emit("    $si3 = Add %hdr_end %i");
  fDisp.emit("    $bv = RegionLoad u8x1 11 $si3");
  fDisp.emit("    $di3 = Add %out_off %i");
  fDisp.emit("    RegionStore u8x1 14 $di3 $bv");
  fDisp.emit("    %i = Add %i 1");
  fDisp.emit("    Br 0");
  fDisp.emit("  End");
  fDisp.emit("End");
  fDisp.emit("End %blen");
  return m.render();
}

function buildHarnessMainRls(): string {
  const m = new RlsModule("STDIO|FS_READ|FS_WRITE|NET|CLOCK|DIVERGE|FFI");
  m.s("K_ID", "id");
  m.s("K_OP", "op");
  m.s("K_ARGS", "args");
  m.s("R_ID", "{\"id\":");
  m.s("R_OK_DATA", ",\"ok\":true,\"data\":");
  m.s("R_ERR_CODE", ",\"ok\":false,\"code\":");
  m.s("R_ERR_MSG", ",\"message\":\"");
  m.s("R_ERR_END", "\"}\n");
  m.s("R_OK_END", "}\n");
  m.const("LINE_OFF", "1048576");
  m.const("RESP_OFF", "2097152");
  m.const("PATH_OFF", "400000");

  m.importRegion("zdom.in", 0, 0, 8388608, "u8:plain");
  m.importRegion("zdom.out", 1, 0, 8388608, "u8:plain");
  m.importRegion("zdom.meta", 2, 0, 64, "i64:plain");
  m.importRegion("json.src", 3, 0, 4194304, "u8:plain");
  m.importRegion("json.tape", 4, 0, 4194304, "i64:plain");
  m.importRegion("json.stack", 5, 0, 256, "i64:plain");
  m.importRegion("json.out", 6, 0, 4194304, "u8:plain");
  m.importRegion("zcac.in", 7, 0, 16777216, "u8:plain");
  m.importRegion("zcac.out", 8, 0, 33554432, "u8:plain");
  m.importRegion("zcac.key", 9, 0, 512, "u8:plain");
  m.importRegion("zcac.meta", 10, 0, 64, "i64:plain");
  m.importRegion("zcactx.buf", 11, 0, 524288, "u8:plain");
  m.importRegion("zcactx.idx", 12, 0, 2048, "i64:plain");
  m.importRegion("zcah.req", 13, 0, 33554432, "u8:plain");
  m.importRegion("zcah.resp", 14, 0, 33554432, "u8:plain");
  m.importRegion("zcah.meta", 15, 0, 128, "i64:plain");
  m.importRegion("zcaapi.in", 16, 0, 16777216, "u8:plain");
  m.importRegion("zcaapi.out", 17, 0, 16777216, "u8:plain");
  m.importRegion("zcaapi.meta", 18, 0, 64, "i64:plain");

  m.importFunc("zca_stubs::init", 0, "7..=18");
  m.importFunc("zdb::open_path", 1, "11,12");
  m.importFunc("zcaapi::set_port", 1, "18");
  m.importFunc("json::init", 0, "3..=6");
  m.importFunc("json::parse", 1, "3,4,5");
  m.importFunc("json::obj_find_key", 3, "3,4,6");
  m.importFunc("json::read_i64", 1, "3,4");
  m.importFunc("json::unescape_str", 2, "3,4,6");
  m.importFunc("json::node_off", 1, "4");
  m.importFunc("json::node_len", 1, "4");
  m.importFunc("zdom::init", 0, "0,1,2");
  m.importFunc("zdom::dispatch_op", 3, "0..=18");

  const fSeg = m.defineFunc("out_seg", ["cur", "so", "sl"], "1", false);
  fSeg.local("i");
  fSeg.emit("%i = 0");
  fSeg.emit("Block");
  fSeg.emit("  Loop");
  fSeg.emit("    $lt = CmpLt %i %sl");
  fSeg.emit("    $dn = MaskNot $lt");
  fSeg.emit("    BrIf $dn 1");
  fSeg.emit("    $si = Add %so %i");
  fSeg.emit("    $b = ConstDataLoad u8x1 0 $si");
  fSeg.emit("    $di = Add %cur %i");
  fSeg.emit("    RegionStore u8x1 1 $di $b");
  fSeg.emit("    %i = Add %i 1");
  fSeg.emit("    Br 0");
  fSeg.emit("  End");
  fSeg.emit("End");
  fSeg.emit("$nc = Add %cur %sl");
  fSeg.emit("End $nc");

  const fNum = m.defineFunc("out_i64", ["cur", "val"], "1", false);
  for (const l of ["v", "st", "lo", "hi"]) fNum.local(l);
  fNum.emit("%v = %val");
  fNum.emit("$z = CmpEq %v 0");
  fNum.emit("If $z");
  fNum.emit("  $b48 = Cast u8x1 48");
  fNum.emit("  RegionStore u8x1 1 %cur $b48");
  fNum.emit("  $n1 = Add %cur 1");
  fNum.emit("  Return $n1");
  fNum.emit("End");
  fNum.emit("$neg = CmpLt %v 0");
  fNum.emit("If $neg");
  fNum.emit("  $b45 = Cast u8x1 45");
  fNum.emit("  RegionStore u8x1 1 %cur $b45");
  fNum.emit("  %cur = Add %cur 1");
  fNum.emit("  %v = Sub 0 %v");
  fNum.emit("End");
  fNum.emit("%st = %cur");
  fNum.emit("Block");
  fNum.emit("  Loop");
  fNum.emit("    $gt = CmpGt %v 0");
  fNum.emit("    $dn = MaskNot $gt");
  fNum.emit("    BrIf $dn 1");
  fNum.emit("    $d = Rem %v 10");
  fNum.emit("    $ch = Add $d 48");
  fNum.emit("    $bu = Cast u8x1 $ch");
  fNum.emit("    RegionStore u8x1 1 %cur $bu");
  fNum.emit("    %cur = Add %cur 1");
  fNum.emit("    %v = Div %v 10");
  fNum.emit("    Br 0");
  fNum.emit("  End");
  fNum.emit("End");
  fNum.emit("%lo = %st");
  fNum.emit("%hi = Sub %cur 1");
  fNum.emit("Block");
  fNum.emit("  Loop");
  fNum.emit("    $lt = CmpLt %lo %hi");
  fNum.emit("    $dn2 = MaskNot $lt");
  fNum.emit("    BrIf $dn2 1");
  fNum.emit("    $a = RegionLoad u8x1 1 %lo");
  fNum.emit("    $b = RegionLoad u8x1 1 %hi");
  fNum.emit("    RegionStore u8x1 1 %lo $b");
  fNum.emit("    RegionStore u8x1 1 %hi $a");
  fNum.emit("    %lo = Add %lo 1");
  fNum.emit("    %hi = Sub %hi 1");
  fNum.emit("    Br 0");
  fNum.emit("  End");
  fNum.emit("End");
  fNum.emit("End %cur");

  const fMain = m.defineFunc("zdom_test::main", [], "0..=18", true);
  for (const l of ["plen", "port_len", "port", "i", "llen", "ch", "req_id", "op_len", "ar_off", "ar_len", "rc", "wcur"]) {
    fMain.local(l);
  }
  fMain.emit("_ = Call zca_stubs::init()");
  fMain.emit("_ = Call json::init()");
  fMain.emit("_ = Call zdom::init()");

  fMain.emit("$a0 = ConstI64 0");
  fMain.emit("$po = ConstI64 PATH_OFF");
  fMain.emit("$pmax = ConstI64 4096");
  fMain.emit("%plen = SysArgv i64x1 a=$a0 b=11 c=$po d=$pmax");
  fMain.emit("$pnul = Add PATH_OFF %plen");
  fMain.emit("$z0b = Cast u8x1 0");
  fMain.emit("RegionStore u8x1 11 $pnul $z0b");
  fMain.emit("$orc = Call zdb::open_path(%plen)");
  fMain.emit("$ook = CmpEq $orc 0");
  fMain.emit("$obad = MaskNot $ook");
  fMain.emit("If $obad");
  fMain.emit("  $e2 = ConstI64 2");
  fMain.emit("  _ = SysExit i64x1 a=$e2 b=0");
  fMain.emit("End");

  fMain.emit("$a1 = ConstI64 1");
  fMain.emit("$z0 = ConstI64 0");
  fMain.emit("$m32 = ConstI64 32");
  fMain.emit("%port_len = SysArgv i64x1 a=$a1 b=0 c=$z0 d=$m32");
  fMain.emit("%port = 0");
  fMain.emit("%i = 0");
  fMain.emit("Block");
  fMain.emit("  Loop");
  fMain.emit("    $lt = CmpLt %i %port_len");
  fMain.emit("    $dn = MaskNot $lt");
  fMain.emit("    BrIf $dn 1");
  fMain.emit("    $du = RegionLoad u8x1 0 %i");
  fMain.emit("    $dui = Cast $du");
  fMain.emit("    $di = Sub $dui 48");
  fMain.emit("    $p10 = Mul %port 10");
  fMain.emit("    %port = Add $p10 $di");
  fMain.emit("    %i = Add %i 1");
  fMain.emit("    Br 0");
  fMain.emit("  End");
  fMain.emit("End");
  fMain.emit("_ = Call zcaapi::set_port(%port)");

  fMain.emit("Block");
  fMain.emit("  Loop");
  fMain.emit("    %llen = 0");
  fMain.emit("    Block");
  fMain.emit("      Loop");
  fMain.emit("        $fd0 = ConstI64 0");
  fMain.emit("        $lo = Add LINE_OFF %llen");
  fMain.emit("        $one = ConstI64 1");
  fMain.emit("        $rn = SysRead i64x1 a=$fd0 b=0 c=$lo d=$one");
  fMain.emit("        $eof = CmpLt $rn 1");
  fMain.emit("        If $eof");
  fMain.emit("          $emp = CmpEq %llen 0");
  fMain.emit("          If $emp");
  fMain.emit("            $e0 = ConstI64 0");
  fMain.emit("            _ = SysExit i64x1 a=$e0 b=0");
  fMain.emit("          End");
  fMain.emit("          Br 2");
  fMain.emit("        End");
  fMain.emit("        $cu = RegionLoad u8x1 0 $lo");
  fMain.emit("        %ch = Cast $cu");
  fMain.emit("        $is_nl = CmpEq %ch 10");
  fMain.emit("        If $is_nl");
  fMain.emit("          Br 2");
  fMain.emit("        End");
  fMain.emit("        $is_cr = CmpEq %ch 13");
  fMain.emit("        $not_cr = MaskNot $is_cr");
  fMain.emit("        If $not_cr");
  fMain.emit("          %llen = Add %llen 1");
  fMain.emit("        End");
  fMain.emit("        Br 0");
  fMain.emit("      End");
  fMain.emit("    End");
  fMain.emit("    $has_l = CmpGt %llen 0");
  fMain.emit("    If $has_l");
  fMain.emit("      %i = 0");
  fMain.emit("      Block");
  fMain.emit("        Loop");
  fMain.emit("          $lt2 = CmpLt %i %llen");
  fMain.emit("          $dn2 = MaskNot $lt2");
  fMain.emit("          BrIf $dn2 1");
  fMain.emit("          $si = Add LINE_OFF %i");
  fMain.emit("          $bv = RegionLoad u8x1 0 $si");
  fMain.emit("          RegionStore u8x1 3 %i $bv");
  fMain.emit("          %i = Add %i 1");
  fMain.emit("          Br 0");
  fMain.emit("        End");
  fMain.emit("      End");
  fMain.emit("      _ = Call json::parse(%llen)");

  fMain.emit("      %i = 0");
  fMain.emit("      Block");
  fMain.emit("        Loop");
  fMain.emit("          $lti = CmpLt %i K_ID.len");
  fMain.emit("          $dni = MaskNot $lti");
  fMain.emit("          BrIf $dni 1");
  fMain.emit("          $sii = Add K_ID.off %i");
  fMain.emit("          $bi = ConstDataLoad u8x1 0 $sii");
  fMain.emit("          RegionStore u8x1 6 %i $bi");
  fMain.emit("          %i = Add %i 1");
  fMain.emit("          Br 0");
  fMain.emit("        End");
  fMain.emit("      End");
  fMain.emit("      $id_n = Call json::obj_find_key(0, 0, K_ID.len)");
  fMain.emit("      %req_id = Call json::read_i64($id_n)");

  fMain.emit("      %i = 0");
  fMain.emit("      Block");
  fMain.emit("        Loop");
  fMain.emit("          $lto = CmpLt %i K_OP.len");
  fMain.emit("          $dno = MaskNot $lto");
  fMain.emit("          BrIf $dno 1");
  fMain.emit("          $sio = Add K_OP.off %i");
  fMain.emit("          $bo = ConstDataLoad u8x1 0 $sio");
  fMain.emit("          RegionStore u8x1 6 %i $bo");
  fMain.emit("          %i = Add %i 1");
  fMain.emit("          Br 0");
  fMain.emit("        End");
  fMain.emit("      End");
  fMain.emit("      $op_n = Call json::obj_find_key(0, 0, K_OP.len)");
  fMain.emit("      %op_len = Call json::unescape_str($op_n, 128)");
  fMain.emit("      %i = 0");
  fMain.emit("      Block");
  fMain.emit("        Loop");
  fMain.emit("          $ltoc = CmpLt %i %op_len");
  fMain.emit("          $dnoc = MaskNot $ltoc");
  fMain.emit("          BrIf $dnoc 1");
  fMain.emit("          $so2 = Add 128 %i");
  fMain.emit("          $boc = RegionLoad u8x1 6 $so2");
  fMain.emit("          RegionStore u8x1 0 %i $boc");
  fMain.emit("          %i = Add %i 1");
  fMain.emit("          Br 0");
  fMain.emit("        End");
  fMain.emit("      End");

  fMain.emit("      %i = 0");
  fMain.emit("      Block");
  fMain.emit("        Loop");
  fMain.emit("          $lta = CmpLt %i K_ARGS.len");
  fMain.emit("          $dna = MaskNot $lta");
  fMain.emit("          BrIf $dna 1");
  fMain.emit("          $sia = Add K_ARGS.off %i");
  fMain.emit("          $ba = ConstDataLoad u8x1 0 $sia");
  fMain.emit("          RegionStore u8x1 6 %i $ba");
  fMain.emit("          %i = Add %i 1");
  fMain.emit("          Br 0");
  fMain.emit("        End");
  fMain.emit("      End");
  fMain.emit("      $ar_n = Call json::obj_find_key(0, 0, K_ARGS.len)");
  fMain.emit("      $has_ar = CmpGt $ar_n -1");
  fMain.emit("      If $has_ar");
  fMain.emit("        %ar_off = Call json::node_off($ar_n)");
  fMain.emit("        %ar_len = Call json::node_len($ar_n)");
  fMain.emit("        %i = 0");
  fMain.emit("        Block");
  fMain.emit("          Loop");
  fMain.emit("            $ltac = CmpLt %i %ar_len");
  fMain.emit("            $dnac = MaskNot $ltac");
  fMain.emit("            BrIf $dnac 1");
  fMain.emit("            $sac = Add %ar_off %i");
  fMain.emit("            $bac = RegionLoad u8x1 3 $sac");
  fMain.emit("            $dac = Add 256 %i");
  fMain.emit("            RegionStore u8x1 0 $dac $bac");
  fMain.emit("            %i = Add %i 1");
  fMain.emit("            Br 0");
  fMain.emit("          End");
  fMain.emit("        End");
  fMain.emit("      Else");
  fMain.emit("        %ar_len = 2");
  fMain.emit("        $b123 = Cast u8x1 123");
  fMain.emit("        $b125 = Cast u8x1 125");
  fMain.emit("        RegionStore u8x1 0 256 $b123");
  fMain.emit("        RegionStore u8x1 0 257 $b125");
  fMain.emit("      End");

  fMain.emit("      $op_sp = BitAnd %op_len 0xFFFFFFFF");
  fMain.emit("      $ar_hi = Shl 256 32");
  fMain.emit("      $ar_lo = BitAnd %ar_len 0xFFFFFFFF");
  fMain.emit("      $ar_sp = BitOr $ar_hi $ar_lo");
  fMain.emit("      %rc = Call zdom::dispatch_op($op_sp, $ar_sp, 0)");

  fMain.emit("      %wcur = RESP_OFF");
  fMain.emit(`      %wcur = Call ${fSeg.fid}(%wcur, R_ID.off, R_ID.len)`);
  fMain.emit(`      %wcur = Call ${fNum.fid}(%wcur, %req_id)`);
  fMain.emit("      $ok_r = CmpGt %rc -1");
  fMain.emit("      If $ok_r");
  fMain.emit(`        %wcur = Call ${fSeg.fid}(%wcur, R_OK_DATA.off, R_OK_DATA.len)`);
  fMain.emit("        %i = 0");
  fMain.emit("        Block");
  fMain.emit("          Loop");
  fMain.emit("            $ltr = CmpLt %i %rc");
  fMain.emit("            $dnr = MaskNot $ltr");
  fMain.emit("            BrIf $dnr 1");
  fMain.emit("            $br = RegionLoad u8x1 1 %i");
  fMain.emit("            RegionStore u8x1 1 %wcur $br");
  fMain.emit("            %wcur = Add %wcur 1");
  fMain.emit("            %i = Add %i 1");
  fMain.emit("            Br 0");
  fMain.emit("          End");
  fMain.emit("        End");
  fMain.emit(`        %wcur = Call ${fSeg.fid}(%wcur, R_OK_END.off, R_OK_END.len)`);
  fMain.emit("      Else");
  fMain.emit(`        %wcur = Call ${fSeg.fid}(%wcur, R_ERR_CODE.off, R_ERR_CODE.len)`);
  fMain.emit(`        %wcur = Call ${fNum.fid}(%wcur, %rc)`);
  fMain.emit(`        %wcur = Call ${fSeg.fid}(%wcur, R_ERR_MSG.off, R_ERR_MSG.len)`);
  fMain.emit("        $elen = RegionLoad i64x1 2 1");
  fMain.emit("        %i = 0");
  fMain.emit("        Block");
  fMain.emit("          Loop");
  fMain.emit("            $lte = CmpLt %i $elen");
  fMain.emit("            $dne = MaskNot $lte");
  fMain.emit("            BrIf $dne 1");
  fMain.emit("            $be = RegionLoad u8x1 1 %i");
  fMain.emit("            $bei = Cast $be");
  fMain.emit("            $isq = CmpEq $bei 34");
  fMain.emit("            If $isq");
  fMain.emit("              $bsl = Cast u8x1 92");
  fMain.emit("              RegionStore u8x1 1 %wcur $bsl");
  fMain.emit("              %wcur = Add %wcur 1");
  fMain.emit("            End");
  fMain.emit("            RegionStore u8x1 1 %wcur $be");
  fMain.emit("            %wcur = Add %wcur 1");
  fMain.emit("            %i = Add %i 1");
  fMain.emit("            Br 0");
  fMain.emit("          End");
  fMain.emit("        End");
  fMain.emit(`        %wcur = Call ${fSeg.fid}(%wcur, R_ERR_END.off, R_ERR_END.len)`);
  fMain.emit("      End");
  fMain.emit("      $fd1 = ConstI64 1");
  fMain.emit("      $ro_w = ConstI64 RESP_OFF");
  fMain.emit("      $rl_w = Sub %wcur RESP_OFF");
  fMain.emit("      _ = SysWrite i64x1 a=$fd1 b=1 c=$ro_w d=$rl_w");
  fMain.emit("    End");
  fMain.emit("    Br 0");
  fMain.emit("  End");
  fMain.emit("End");
  fMain.emit("End 0");

  m.entryFid = fMain.fid;
  return m.render();
}

interface RecordedCall {
  op: string;
  accId: number;
  args: any;
}

describe("rul-core/zalo/zalo_domain_ops.rls (all 12 Zalo domain ops)", () => {
  let tmpDir = "";
  let dbPath = "";
  let binPath = "";
  let db: Database;
  let server: ReturnType<typeof Bun.serve>;
  const calls: RecordedCall[] = [];
  let seq = 1;

  async function runWorkerRequests(reqs: Array<{ op: string; args: Record<string, any> }>): Promise<{
    replies: Map<number, any>;
    events: Array<{ event: string; data: any }>;
  }> {
    const lines = reqs.map((r) => JSON.stringify({ id: seq++, op: r.op, args: r.args }));
    const ids = lines.map((l) => JSON.parse(l).id as number);
    const proc = Bun.spawn({
      cmd: [binPath, dbPath, String(server.port)],
      stdin: Buffer.from(lines.join("\n") + "\n", "utf8"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`harness exited with ${exitCode}\nstderr=${stderrText}\nstdout=${stdoutText}`);
    }
    const replies = new Map<number, any>();
    const events: Array<{ event: string; data: any }> = [];
    for (const raw of stdoutText.split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch (e) {
        throw new Error(`Invalid JSON stdout line: ${JSON.stringify(line)} (hex=${Buffer.from(line).toString("hex")})`);
      }
      if (obj.event) {
        events.push(obj);
      } else if (typeof obj.id === "number") {
        replies.set(obj.id, obj);
      }
    }
    for (const id of ids) {
      if (!replies.has(id)) {
        throw new Error(`missing reply for id=${id}; raw stdout=${stdoutText}`);
      }
    }
    return { replies, events };
  }

  async function callOp(
    op: string,
    args: Record<string, any>,
  ): Promise<{ reply: any; events: Array<{ event: string; data: any }> }> {
    const startId = seq;
    const { replies, events } = await runWorkerRequests([{ op, args }]);
    return { reply: replies.get(startId), events };
  }

  beforeAll(() => {
    const rulBin = resolveRulBin();
    const stdlibDir = resolveStdlibDir();
    tmpDir = mkdtempSync(join(tmpdir(), "rs-zdom-m4-"));
    dbPath = join(tmpDir, "rustsale.db");

    // 1. Initialize isolated SQLite DB using exact production schema.sql + leads & templates
    db = new Database(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS leads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        company TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'new',
        value REAL NOT NULL DEFAULT 0.0,
        last_activity TEXT NOT NULL DEFAULT '',
        owner TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        about TEXT,
        address TEXT,
        has_zalo INTEGER DEFAULT NULL,
        zalo_reached INTEGER NOT NULL DEFAULT 0,
        zalo_uid TEXT,
        zalo_status TEXT DEFAULT 'UNTESTED'
      );
      CREATE TABLE IF NOT EXISTS templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'zalo',
        content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    db.exec(readFileSync(CONV_SCHEMA_SQL, "utf8"));

    const spoolFile1 = join(tmpDir, "report.pdf");
    const spoolFile2 = join(tmpDir, "photo.png");
    writeFileSync(spoolFile1, "PDF-DUMMY-CONTENT-1234567890");
    writeFileSync(spoolFile2, "PNG-DUMMY-CONTENT-ABCDEF");

    const now = "2026-12-15T00:00:00Z";
    db.exec(`
      INSERT INTO channel_accounts (id, channel, provider_account_key, display_name, connection_status, created_at, updated_at)
      VALUES
        (1, 'zalo', 'IMEI-001', 'Sales Zalo 1', 'connected', '${now}', '${now}'),
        (2, 'zalo', 'IMEI-002', 'Sales Zalo 2', 'connected', '${now}', '${now}'),
        (3, 'zalo', 'IMEI-003', 'Disconnected Zalo', 'disconnected', '${now}', '${now}');

      INSERT INTO channel_conversations (id, channel_account_id, external_thread_id, kind, title, created_at, updated_at)
      VALUES
        (10, 1, 'uid_alice',  'direct', 'Alice Nguyen', '${now}', '${now}'),
        (20, 1, 'grp_team_1', 'group',  'Nhom Ban Hang', '${now}', '${now}'),
        (30, 2, 'uid_bob',    'direct', 'Bob Tran', '${now}', '${now}'),
        (40, 3, 'uid_disc',   'direct', 'Disconnected Chat', '${now}', '${now}');

      INSERT INTO messages (id, conversation_id, direction, provider_message_id, provider_client_message_id, content_type, text_content, content_json, provider_timestamp, ingested_at, status)
      VALUES
        (100, 10, 'outbound', 'pmsg_100', 'cmsg_100', 'text', 'Tin nhan goc 100', '{}', '${now}', '${now}', 'sent'),
        (101, 10, 'inbound',  'pmsg_101', 'cmsg_101', 'text', 'Tin nhan den 101', '{}', '${now}', '${now}', 'received'),
        (102, 10, 'outbound', NULL,       'cmsg_102', 'text', 'Tin dang gui',     '{}', '${now}', '${now}', 'pending'),
        (103, 20, 'outbound', 'pmsg_103', 'cmsg_103', 'text', 'Tin nhom 103',     '{}', '${now}', '${now}', 'sent');

      INSERT INTO templates (id, name, channel, content)
      VALUES (1, 'Chao khach', 'zalo', 'Xin chao anh chi tu RustSale v4!');

      INSERT INTO leads (id, name, phone, zalo_uid, zalo_reached)
      VALUES
        (1, 'Khach A', '0901234567', NULL, 0),
        (2, 'Khach B', '0902222222', 'uid_existing_2', 0),
        (3, 'Khach C', '0999999999', NULL, 0);
    `);

    const insStage = db.prepare(
      `INSERT INTO conversation_staged_attachments
         (id, conversation_id, staged_attachment_id, media_type, mime_type, file_name, file_size_bytes, local_path, status, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insStage.run("s1", 10, "stage-ok-1", "file", "application/pdf", "report.pdf", 28, spoolFile1, "staged", "2099-01-01T00:00:00Z", now);
    insStage.run("s2", 10, "stage-ok-2", "image", "image/png", "photo.png", 24, spoolFile2, "staged", "2099-01-01T00:00:00Z", now);
    insStage.run("s3", 10, "stage-claimed", "file", "application/pdf", "used.pdf", 10, spoolFile1, "claimed", "2099-01-01T00:00:00Z", now);
    insStage.run("s4", 10, "stage-expired", "file", "application/pdf", "old.pdf", 10, spoolFile1, "expired", "2020-01-01T00:00:00Z", now);

    // 2. Start real loopback mock Zalo API server
    let msgCounter = 5000;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const op = req.headers.get("x-zca-op") ?? "";
        const accId = Number(req.headers.get("x-zca-acc") ?? "0");
        const text = await req.text();
        const args = text ? JSON.parse(text) : {};
        calls.push({ op, accId, args });

        const jsonResp = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "content-type": "application/json" },
          });

        switch (op) {
          case "send_friend_request":
            return jsonResp({ error_code: 0, data: { toid: args.toid } });
          case "upload_attachment":
            return jsonResp({
              fileUrl: `https://cdn.mock.zalo.local/${args.fileName ?? "file"}`,
              normalUrl: `https://cdn.mock.zalo.local/norm/${args.fileName ?? "file"}`,
              fileId: "fid_9901",
              checksum: "md5mockchecksum",
              totalSize: 28,
            });
          case "send_message":
          case "custom": {
            const mid = `zmsg_${++msgCounter}`;
            const cid = `zcli_${msgCounter}`;
            return jsonResp({ msgId: mid, cliMsgId: cid });
          }
          case "find_user":
            if (args.phone === "0999999999") {
              return jsonResp({ error_code: 216, error_message: "User not found" }, 404);
            }
            return jsonResp({
              uid: args.phone === "0901234567" ? "uid_901" : `uid_${args.phone}`,
              display_name: `User ${args.phone}`,
              avatar: "https://avatar.mock.zalo.local/u.jpg",
            });
          case "forward_message":
            return jsonResp({
              success: (args.threadIds ?? []).map((t: string) => ({ threadId: t, msgId: `fwd_${++msgCounter}` })),
              failed: [],
            });
          case "set_reaction":
            return jsonResp({ msgId: args.msgId, rType: args.rType, ok: true });
          case "undo":
            return jsonResp({ status: 1, msgId: args.msgId });
          case "get_stickers":
            return jsonResp({
              sugg_sticker: [
                { id: 1001, cateId: 50, type: 1, stickerWebpUrl: "https://stk.mock/1001.webp", text: "hi" },
                { id: 1002, cateId: 50, type: 1, stickerUrl: "https://stk.mock/1002.png", text: "hello" },
                { id: 1003, cateId: 51, type: 2, stickerSpriteUrl: "https://stk.mock/1003.png", text: "wave" },
              ],
            });
          case "get_stickers_detail":
            return jsonResp({
              id: args.stickerId,
              cateId: 50,
              type: 1,
              stickerWebpUrl: `https://stk.mock/${args.stickerId}.webp`,
              text: "detail",
            });
          case "get_group_info":
            return jsonResp({
              gridInfoMap: {
                grp_team_1: {
                  groupId: "grp_team_1",
                  name: "Nhom Ban Hang",
                  creatorId: "uid_m1",
                  adminIds: ["uid_m2"],
                  memVerList: ["uid_m1_0", "uid_m2_0", "uid_m3_0"],
                },
              },
            });
          case "get_group_members_info":
            return jsonResp({
              profiles: {
                uid_m1: { displayName: "Minh Truong", avatar: "https://av.mock/m1.jpg", zaloName: "minhtruong" },
                uid_m2: { displayName: "Lan Pho", avatar: "https://av.mock/m2.jpg", zaloName: "lanpho" },
                uid_m3: { displayName: "Nam Thanh Vien", avatar: "https://av.mock/m3.jpg", zaloName: "namtv" },
              },
            });
          case "get_group_chat_history":
            return jsonResp({
              groupMsgs: [
                { msgId: "gh_1", cliMsgId: "gc_1", uidFrom: "uid_m1", content: "Chao ca nhom", ts: "1734220800000" },
                { msgId: "gh_2", cliMsgId: "gc_2", uidFrom: "uid_m2", content: "Bao cao doanh so hom nay", ts: "1734220860000" },
              ],
            });
          default:
            return jsonResp({ error: `unexpected op: ${op}` }, 400);
        }
      },
    });

    // 3. Emit temp stubs and link + compile native ELF64 test harness
    const depsPath = join(tmpDir, "stub_deps.rls");
    const zdbPath = join(tmpDir, "stub_zdb.rls");
    const zcaApiPath = join(tmpDir, "stub_zcaapi.rls");
    const mainPath = join(tmpDir, "harness_main.rls");
    const linkedPath = join(tmpDir, "harness.linked.rl");
    binPath = join(tmpDir, "zdom-harness");

    writeFileSync(depsPath, buildStubDepsRls());
    writeFileSync(zdbPath, buildStubZdbRls());
    writeFileSync(zcaApiPath, buildStubZcaApiRls());
    writeFileSync(mainPath, buildHarnessMainRls());

    for (const p of [depsPath, zdbPath, zcaApiPath, ZALO_DOMAIN_RLS]) {
      const chk = Bun.spawnSync({ cmd: [rulBin, "check", "--module", p], stdout: "pipe", stderr: "pipe" });
      if (chk.exitCode !== 0) {
        throw new Error(`rul check --module failed on ${p}:\n${chk.stderr.toString()}\n${chk.stdout.toString()}`);
      }
    }

    const link = Bun.spawnSync({
      cmd: [
        rulBin,
        "link",
        "-O",
        "--entry",
        "zdom_test::main",
        join(stdlibDir, "json_tape.rls"),
        depsPath,
        zdbPath,
        zcaApiPath,
        ZALO_DOMAIN_RLS,
        mainPath,
        "-o",
        linkedPath,
      ],
      stdout: "pipe",
      stderr: "pipe",
    });
    if (link.exitCode !== 0) {
      throw new Error(`rul link failed:\n${link.stderr.toString()}\n${link.stdout.toString()}`);
    }

    const build = Bun.spawnSync({
      cmd: [rulBin, "build", "-O", linkedPath, "-o", binPath],
      stdout: "pipe",
      stderr: "pipe",
    });
    if (build.exitCode !== 0) {
      throw new Error(`rul build failed:\n${build.stderr.toString()}\n${build.stdout.toString()}`);
    }
  });

  afterAll(() => {
    try {
      server?.stop(true);
    } catch {}
    try {
      db?.close();
    } catch {}
    if (tmpDir && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("1. conversationNetwork.sendZaloFriendRequest (happy path + -315 missing targetUid + -301 disconnected)", async () => {
    const missing = await callOp("conversationNetwork.sendZaloFriendRequest", { channelAccountId: 1 });
    expect(missing.reply.ok).toBe(false);
    expect(missing.reply.code).toBe(-315);

    const disc = await callOp("conversationNetwork.sendZaloFriendRequest", {
      channelAccountId: 3,
      targetUid: "uid_target_99",
    });
    expect(disc.reply.ok).toBe(false);
    expect(disc.reply.code).toBe(-301);

    calls.length = 0;
    const ok = await callOp("conversationNetwork.sendZaloFriendRequest", {
      conversationId: 10,
      targetUid: "uid_target_88",
      message: "Ket ban nhe!",
    });
    expect(ok.reply.ok).toBe(true);
    expect(ok.reply.data).toEqual({
      sent: true,
      targetUid: "uid_target_88",
      channelAccountId: 1,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].op).toBe("send_friend_request");
    expect(calls[0].accId).toBe(1);
    expect(calls[0].args.toid).toBe("uid_target_88");
    expect(calls[0].args.msg).toBe("Ket ban nhe!");
  });

  test("2. conversationActions.sendMessage (text + quote + group @mention + sticker + staged file + errors)", async () => {
    // Direct mention rejected with -327
    const dirMention = await callOp("conversationActions.sendMessage", {
      conversationId: 10,
      text: "Hello @Alice",
      mentions: [{ startUtf16: 6, lengthUtf16: 6, externalId: "uid_alice" }],
    });
    expect(dirMention.reply.ok).toBe(false);
    expect(dirMention.reply.code).toBe(-327);

    // Invalid mention range in group rejected with -325
    const badMention = await callOp("conversationActions.sendMessage", {
      conversationId: 20,
      text: "Hi",
      mentions: [{ startUtf16: -1, lengthUtf16: 5, externalId: "uid_m1" }],
    });
    expect(badMention.reply.ok).toBe(false);
    expect(badMention.reply.code).toBe(-325);

    // Quote not ready (no provider_message_id) rejected with -306
    const badQuote = await callOp("conversationActions.sendMessage", {
      conversationId: 10,
      text: "Tra loi tin chua gui",
      replyToMessageId: 102,
    });
    expect(badQuote.reply.ok).toBe(false);
    expect(badQuote.reply.code).toBe(-306);

    // Text + Quote in direct conversation
    calls.length = 0;
    const textQuote = await callOp("conversationActions.sendMessage", {
      conversationId: 10,
      text: "Cam on ban da lien he!",
      replyToMessageId: 100,
    });
    expect(textQuote.reply.ok).toBe(true);
    expect(textQuote.reply.data.conversationId).toBe(10);
    expect(textQuote.reply.data.direction).toBe("outbound");
    expect(textQuote.reply.data.contentType).toBe("text");
    expect(textQuote.reply.data.textContent).toBe("Cam on ban da lien he!");
    expect(textQuote.reply.data.replyToMessageId).toBe(100);
    expect(calls[0].op).toBe("send_message");
    expect(calls[0].args.quote.msgId).toBe("pmsg_100");
    expect(calls[0].args.quote.cliMsgId).toBe("cmsg_100");

    // Group text + @mention
    calls.length = 0;
    const grpMention = await callOp("conversationActions.sendMessage", {
      conversationId: 20,
      text: "Chao @Minh nhe",
      mentions: [{ startUtf16: 5, lengthUtf16: 5, externalId: "uid_m1" }],
    });
    expect(grpMention.reply.ok).toBe(true);
    expect(calls[0].op).toBe("send_message");
    expect(calls[0].args.threadType).toBe(1);
    expect(calls[0].args.mentions).toEqual([{ pos: 5, len: 5, uid: "uid_m1" }]);

    // Sticker (nested sticker object)
    calls.length = 0;
    const stk = await callOp("conversationActions.sendMessage", {
      conversationId: 10,
      sticker: { stickerId: 1001, cateId: 50, stickerType: 1 },
    });
    expect(stk.reply.ok).toBe(true);
    expect(stk.reply.data.contentType).toBe("sticker");
    expect(calls[0].op).toBe("custom");
    expect(calls[0].args.path).toBe("/api/message/sticker?nretry=0");
    expect(calls[0].args.params.stickerId).toBe(1001);

    // Staged attachment errors (-303 claimed, -302 expired)
    const claimed = await callOp("conversationActions.sendMessage", {
      conversationId: 10,
      stagedAttachmentId: "stage-claimed",
    });
    expect(claimed.reply.ok).toBe(false);
    expect(claimed.reply.code).toBe(-303);

    const expired = await callOp("conversationActions.sendMessage", {
      conversationId: 10,
      stagedAttachmentId: "stage-expired",
    });
    expect(expired.reply.ok).toBe(false);
    expect(expired.reply.code).toBe(-302);

    // Valid staged attachment upload + send
    calls.length = 0;
    const media = await callOp("conversationActions.sendMessage", {
      conversationId: 10,
      stagedAttachmentId: "stage-ok-1",
    });
    expect(media.reply.ok).toBe(true);
    expect(media.reply.data.contentType).toBe("image");
    expect(calls.map((c) => c.op)).toEqual(["upload_attachment", "send_message"]);
    const stRow = db
      .prepare("SELECT status FROM conversation_staged_attachments WHERE staged_attachment_id='stage-ok-1'")
      .get() as any;
    expect(stRow.status).toBe("claimed");
    const attRow = db
      .prepare("SELECT file_name, size_bytes FROM message_attachments WHERE message_id=?")
      .get(media.reply.data.id) as any;
    expect(attRow.file_name).toBe("report.pdf");
    expect(attRow.size_bytes).toBe(28);
  });

  test("3. conversationActions.sendBatch (multi-part text + sticker + staged media)", async () => {
    calls.length = 0;
    const res = await callOp("conversationActions.sendBatch", {
      conversationId: 10,
      clientBatchId: "batch-client-01",
      parts: [
        { kind: "text", text: "Gui kem bao gia va hinh anh:" },
        { kind: "sticker", stickerId: 1002, cateId: 50, stickerType: 1 },
        { kind: "attachment", stagedAttachmentId: "stage-ok-2" },
      ],
    });
    expect(res.reply.ok).toBe(true);
    expect(res.reply.data.batchId).toBe("batch-client-01");
    expect(res.reply.data.clientBatchId).toBe("batch-client-01");
    expect(res.reply.data.status).toBe("sent");
    expect(res.reply.data.messages).toHaveLength(3);
    expect(calls.map((c) => c.op)).toEqual(["send_message", "custom", "upload_attachment", "send_message"]);

    const batchRow = db
      .prepare("SELECT status, client_batch_id, part_count FROM message_send_batches WHERE client_batch_id='batch-client-01'")
      .get() as any;
    expect(batchRow.status).toBe("sent");
    expect(batchRow.part_count).toBe(3);
  });

  test("4. conversationNetwork.startDirect (phone lookup via find_user + upsert conversation + send_message)", async () => {
    calls.length = 0;
    const res = await callOp("conversationNetwork.startDirect", {
      channelAccountId: 1,
      phoneOrExternalId: "0908887777",
      displayName: "Khach Moi",
      initialMessage: "Xin chao khach moi!",
    });
    expect(res.reply.ok).toBe(true);
    expect(res.reply.data.conversationId).toBeGreaterThan(0);
    expect(res.reply.data.messageId).toBeGreaterThan(0);
    expect(res.reply.data.channelAccountId).toBe(1);
    expect(res.reply.data.externalThreadId).toBe("uid_0908887777");
    expect(calls.map((c) => c.op)).toEqual(["find_user", "send_message"]);

    const convRow = db
      .prepare("SELECT external_thread_id, kind FROM channel_conversations WHERE id=?")
      .get(res.reply.data.conversationId) as any;
    expect(convRow.external_thread_id).toBe("uid_0908887777");
    expect(convRow.kind).toBe("direct");
  });

  test("5. conversationNetwork.forwardMessage (validates account match -320, missing ids -319, forwards + records DB)", async () => {
    // Cross-account mismatch -> -320
    const mismatch = await callOp("conversationNetwork.forwardMessage", {
      clientOperationId: "fwd-mismatch-01",
      sourceMessageId: 100,
      targetConversationIds: [30],
    });
    expect(mismatch.reply.ok).toBe(false);
    expect(mismatch.reply.code).toBe(-320);

    // Missing provider_message_id -> -319
    const noPid = await callOp("conversationNetwork.forwardMessage", {
      clientOperationId: "fwd-nopid-01",
      sourceMessageId: 102,
      targetConversationIds: [20],
    });
    expect(noPid.reply.ok).toBe(false);
    expect(noPid.reply.code).toBe(-319);

    // Valid forward from direct conv 10 (acc 1) to group conv 20 (acc 1)
    calls.length = 0;
    const ok = await callOp("conversationNetwork.forwardMessage", {
      sourceMessageId: 100,
      clientOperationId: "fwd-op-01",
      targetConversationIds: [20],
    });
    expect(ok.reply.ok).toBe(true);
    expect(ok.reply.data.sourceMessageId).toBe(100);
    expect(ok.reply.data.status).toBe("sent");
    expect(calls[0].op).toBe("forward_message");
    expect(calls[0].args.threadIds).toEqual(["grp_team_1"]);

    const fwdTarget = db
      .prepare("SELECT status, target_conversation_id FROM message_forward_targets WHERE client_operation_id='fwd-op-01'")
      .get() as any;
    expect(fwdTarget.status).toBe("sent");
    expect(fwdTarget.target_conversation_id).toBe(20);
  });

  test("6. conversationNetwork.setReaction (add & remove reaction persisted to message_reactions)", async () => {
    calls.length = 0;
    const add = await callOp("conversationNetwork.setReaction", {
      clientMutationId: "mut-heart-add",
      messageId: 100,
      reaction: "heart",
      active: true,
    });
    expect(add.reply.ok).toBe(true);
    expect(add.reply.data.clientMutationId).toBe("mut-heart-add");
    expect(add.reply.data.messageId).toBe(100);
    expect(add.reply.data.reaction).toBe("heart");
    expect(add.reply.data.requestedActive).toBe(true);
    expect(add.reply.data.status).toBe("succeeded");
    expect(calls[0].op).toBe("set_reaction");
    expect(calls[0].args.icon).toBe("heart");
    expect(calls[0].args.msgId).toBe("pmsg_100");

    let row = db
      .prepare("SELECT removed_at FROM message_reactions WHERE message_id=100 AND reaction='heart'")
      .get() as any;
    expect(row.removed_at).toBeNull();

    calls.length = 0;
    const rem = await callOp("conversationNetwork.setReaction", {
      clientMutationId: "mut-heart-rem",
      messageId: 100,
      reaction: "heart",
      active: false,
    });
    expect(rem.reply.ok).toBe(true);
    expect(rem.reply.data.requestedActive).toBe(false);
    expect(rem.reply.data.status).toBe("succeeded");
    expect(calls[0].args.rType).toBe(-1);

    row = db
      .prepare("SELECT removed_at FROM message_reactions WHERE message_id=100 AND reaction='heart'")
      .get() as any;
    expect(row.removed_at).not.toBeNull();
  });

  test("7. conversationNetwork.recallMessage (rejects inbound -310, recalls outbound, rejects double recall -310)", async () => {
    const inbound = await callOp("conversationNetwork.recallMessage", { messageId: 101 });
    expect(inbound.reply.ok).toBe(false);
    expect(inbound.reply.code).toBe(-310);

    calls.length = 0;
    const ok = await callOp("conversationNetwork.recallMessage", { messageId: 100 });
    expect(ok.reply.ok).toBe(true);
    expect(ok.reply.data.id).toBe(100);
    expect(ok.reply.data.status).toBe("removed");
    expect(calls[0].op).toBe("undo");
    expect(calls[0].args.msgId).toBe("pmsg_100");
    expect(calls[0].args.cliMsgId).toBe("cmsg_100");

    const row = db.prepare("SELECT status, removed_at FROM messages WHERE id=100").get() as any;
    expect(row.status).toBe("removed");
    expect(row.removed_at).not.toBeNull();

    // Second recall on already removed message -> -310
    const again = await callOp("conversationNetwork.recallMessage", { messageId: 100 });
    expect(again.reply.ok).toBe(false);
    expect(again.reply.code).toBe(-310);
  });

  test("8 & 9. conversationNetwork.searchStickers and stickerDetail", async () => {
    calls.length = 0;
    const search = await callOp("conversationNetwork.searchStickers", {
      conversationId: 10,
      keyword: "hello",
      limit: 2,
    });
    expect(search.reply.ok).toBe(true);
    expect(search.reply.data).toHaveLength(2);
    expect(search.reply.data[0]).toEqual({
      stickerId: 1001,
      cateId: 50,
      stickerType: 1,
      url: "https://stk.mock/1001.webp",
    });
    expect(search.reply.data[1]).toEqual({
      stickerId: 1002,
      cateId: 50,
      stickerType: 1,
      url: "https://stk.mock/1002.png",
    });
    expect(calls[0].op).toBe("get_stickers");

    calls.length = 0;
    const detail = await callOp("conversationNetwork.stickerDetail", {
      conversationId: 10,
      stickerId: 1001,
    });
    expect(detail.reply.ok).toBe(true);
    expect(detail.reply.data).toMatchObject({
      stickerId: 1001,
      cateId: 50,
      stickerType: 1,
    });
    expect(calls[0].op).toBe("get_stickers_detail");
  });

  test("10. conversationNetwork.deepScanGroupMembers (hydrates profiles + upserts identities & participants)", async () => {
    calls.length = 0;
    const res = await callOp("conversationNetwork.deepScanGroupMembers", { conversationId: 20 });
    expect(res.reply.ok).toBe(true);
    expect(res.reply.data.discovered_count).toBe(3);
    expect(res.reply.data.profile_hydrated_count).toBe(3);
    expect(res.reply.data.membership_complete).toBe(true);
    expect(res.reply.data.members).toHaveLength(3);
    expect(res.reply.data.members[0]).toMatchObject({
      external_id: "uid_m1",
      display_name: "Minh Truong",
      avatar_url: "https://av.mock/m1.jpg",
      participant_role: "member",
    });
    expect(calls.map((c) => c.op)).toEqual(["get_group_info", "get_group_members_info"]);

    const parts = db
      .prepare(
        `SELECT ci.external_id, ci.display_name, cp.participant_role
         FROM conversation_participants cp
         JOIN channel_identities ci ON ci.id = cp.identity_id
         WHERE cp.conversation_id = 20
         ORDER BY ci.external_id`,
      )
      .all() as any[];
    expect(parts).toEqual([
      { external_id: "uid_m1", display_name: "Minh Truong", participant_role: "member" },
      { external_id: "uid_m2", display_name: "Lan Pho", participant_role: "member" },
      { external_id: "uid_m3", display_name: "Nam Thanh Vien", participant_role: "member" },
    ]);
  });

  test("11. conversationNetwork.syncZaloGroupHistory (idempotent group history backfill)", async () => {
    calls.length = 0;
    const first = await callOp("conversationNetwork.syncZaloGroupHistory", { conversationId: 20, count: 50 });
    expect(first.reply.ok).toBe(true);
    expect(first.reply.data).toBe(2);
    expect(calls[0].op).toBe("get_group_chat_history");

    // Second run must be idempotent -> 0 new rows added
    const second = await callOp("conversationNetwork.syncZaloGroupHistory", { conversationId: 20, count: 50 });
    expect(second.reply.ok).toBe(true);
    expect(second.reply.data).toBe(0);

    const rows = db
      .prepare(
        "SELECT provider_message_id, text_content FROM messages WHERE conversation_id=20 AND provider_message_id IN ('gh_1','gh_2') ORDER BY provider_message_id",
      )
      .all() as any[];
    expect(rows).toEqual([
      { provider_message_id: "gh_1", text_content: "Chao ca nhom" },
      { provider_message_id: "gh_2", text_content: "Bao cao doanh so hom nay" },
    ]);
  });

  test("12. campaigns.startZaloOutreach (rotates IMEIs, resolves phone -> find_user, sends, updates leads, emits progress events)", async () => {
    calls.length = 0;
    const { reply, events } = await callOp("campaigns.startZaloOutreach", {
      template_id: 1,
      lead_ids: [1, 2, 3],
      imeis: ["IMEI-001", "IMEI-002"],
    });
    expect(reply.ok).toBe(true);
    expect(reply.data).toEqual({
      queued: 2,
      skipped: 1,
      skipped_leads: [3],
    });

    // Verify IMEI rotation across account 1 (lead 1), account 2 (lead 2), account 1 (lead 3)
    const sendCalls = calls.filter((c) => c.op === "send_message");
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[0].accId).toBe(1);
    expect(sendCalls[0].args.threadId).toBe("uid_901");
    expect(sendCalls[0].args.msg).toBe("Xin chao anh chi tu RustSale v4!");
    expect(sendCalls[1].accId).toBe(2);
    expect(sendCalls[1].args.threadId).toBe("uid_existing_2");

    // Verify NDJSON progress events emitted on stdout
    expect(events).toHaveLength(3);
    expect(events.map((e) => e.event)).toEqual([
      "zalo-outreach-progress",
      "zalo-outreach-progress",
      "zalo-outreach-progress",
    ]);
    expect(events[0].data).toMatchObject({ leadId: 1, index: 1, total: 3, queued: 1, skipped: 0, status: "sent" });
    expect(events[1].data).toMatchObject({ leadId: 2, index: 2, total: 3, queued: 2, skipped: 0, status: "sent" });
    expect(events[2].data).toMatchObject({ leadId: 3, index: 3, total: 3, queued: 2, skipped: 1, status: "skipped" });

    // Verify leads SQLite mutations
    const leads = db.prepare("SELECT id, zalo_uid, has_zalo, zalo_reached FROM leads ORDER BY id").all() as any[];
    expect(leads).toEqual([
      { id: 1, zalo_uid: "uid_901", has_zalo: 1, zalo_reached: 1 },
      { id: 2, zalo_uid: "uid_existing_2", has_zalo: null, zalo_reached: 1 },
      { id: 3, zalo_uid: null, has_zalo: null, zalo_reached: 0 },
    ]);
  });
});
