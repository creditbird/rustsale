#!/usr/bin/env bun
// RSL -> .rls translator (RS-V4 #347). 0 Rust: pure TypeScript run by bun.
//
// RSL ("Rul Source Lite") is a thin, C-like surface over the Rul SSA graph. Every construct maps
// one-to-one onto frozen Rul opcodes; there is no runtime, no library and no new codegen in Rust.
// The committed rul-core/cli/*.rls files are the build input of `rul link`; *.rsl is their source and
// `bun scripts/v4/rulgen/rsl.ts` regenerates them (CI checks they are identical).
//
// Language summary (see docs/v4/rul-cli.md):
//   cap A|B;                         capability mask of this module
//   use "other.rsl";                 link-time dependency (its exported funcs/regions are imported)
//   include "tmpl.rsl";              textual include (templates and consts only)
//   const N = expr;                  compile-time i64
//   region r: u8[N];                 module region (u8 or i64 elements); every local region is exported
//   global g;                        module scalar kept in the module's hidden i64 region
//   data D = "text\n";               read-only bytes
//   ffi name = "lib.so.6" "sym" (i64, nul, ro, mut) -> i64;   nul/ro/mut take `@region, off, len`
//   func f(a, @r, b) {..}            @r params are region params (compile-time; one instance per use)
//   export func f(..) {..}
//   let x = e;  x = e;  r[i] = e;  if/else  while  break  continue  return
//   expressions: + - * / % & | ^ << >> (ShrU) >>s  == != < > <= >=  && || ! ~ ; r[i]; calls
//   builtins: len(@r) new(@r,n) grow(@r,n) copy_lit(@r,off,"s") eq_lit(@r,off,len,"s") lit_len("s")
//             sys_argc() sys_argv(i,@r,off,max) sys_read/sys_write(fd,@r,off,len) sys_close(fd) sys_exit(c)
//             sys_open(@r,off,len,flags,mode) sys_stat(@r,off,len,@out64,outoff) sys_clock(id)
//             sys_socket(d,t,f) sys_connect(fd,@r,off,len) sys_setsockopt(fd,o,v)
//             sys_epoll_create() sys_epoll_ctl(ep,op,fd,events) sys_epoll_wait(ep,@out64,off,max,timeout_ms)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, basename, resolve } from "node:path";

// ---------------------------------------------------------------- lexer
type Tok = { t: "num" | "id" | "str" | "op" | "eof"; v: string; n?: bigint; line: number };
const OPS3 = [">>s"];
const OPS2 = ["==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "->"];
function lex(src: string, file: string): Tok[] {
  const out: Tok[] = [];
  let i = 0, line = 1;
  const err = (m: string): never => { throw new Error(`${file}:${line}: ${m}`); };
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") line++; i++; } i += 2; continue; }
    if (/[0-9]/.test(c)) {
      let j = i;
      if (c === "0" && (src[i + 1] === "x" || src[i + 1] === "X")) { j += 2; while (/[0-9a-fA-F_]/.test(src[j] ?? "")) j++; }
      else while (/[0-9_]/.test(src[j] ?? "")) j++;
      out.push({ t: "num", v: src.slice(i, j), n: BigInt(src.slice(i, j).replace(/_/g, "")), line }); i = j; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i; while (/[A-Za-z0-9_:.]/.test(src[j] ?? "")) j++;
      // a trailing ':' is a label/type separator, not part of the identifier
      let id = src.slice(i, j); while (id.endsWith(":")) { id = id.slice(0, -1); j--; }
      out.push({ t: "id", v: id, line }); i = j; continue;
    }
    if (c === '"') {
      let j = i + 1, s = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\") {
          const e = src[j + 1];
          if (e === "n") s += "\n"; else if (e === "r") s += "\r"; else if (e === "t") s += "\t";
          else if (e === "0") s += "\0"; else if (e === "\\") s += "\\"; else if (e === '"') s += '"';
          else if (e === "x") { s += String.fromCharCode(parseInt(src.slice(j + 2, j + 4), 16)); j += 2; }
          else err(`bad escape \\${e}`);
          j += 2;
        } else { if (src[j] === "\n") line++; s += src[j]; j++; }
      }
      out.push({ t: "str", v: s, line }); i = j + 1; continue;
    }
    if (c === "'") {
      let ch = src[i + 1], j = i + 2;
      if (ch === "\\") { const e = src[i + 2]; ch = e === "n" ? "\n" : e === "r" ? "\r" : e === "t" ? "\t" : e === "0" ? "\0" : e; j = i + 3; }
      if (src[j] !== "'") err("bad char literal");
      out.push({ t: "num", v: ch, n: BigInt(ch.charCodeAt(0)), line }); i = j + 1; continue;
    }
    const three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    if (OPS3.includes(three)) { out.push({ t: "op", v: three, line }); i += 3; continue; }
    if (OPS2.includes(two)) { out.push({ t: "op", v: two, line }); i += 2; continue; }
    out.push({ t: "op", v: c, line }); i++;
  }
  out.push({ t: "eof", v: "<eof>", line });
  return out;
}

// ---------------------------------------------------------------- AST
type Expr =
  | { k: "num"; v: bigint }
  | { k: "var"; name: string }
  | { k: "idx"; reg: string; i: Expr }
  | { k: "call"; name: string; args: Arg[]; line: number }
  | { k: "bin"; op: string; a: Expr; b: Expr }
  | { k: "un"; op: string; a: Expr };
type Arg = { reg?: string; str?: string; e?: Expr };
type Stmt =
  | { k: "let"; name: string; e?: Expr }
  | { k: "set"; name: string; e: Expr }
  | { k: "store"; reg: string; i: Expr; e: Expr }
  | { k: "if"; c: Expr; a: Stmt[]; b: Stmt[] }
  | { k: "while"; c: Expr; body: Stmt[] }
  | { k: "break" } | { k: "continue" }
  | { k: "ret"; e?: Expr }
  | { k: "expr"; e: Expr };
type FuncDef = { name: string; params: { name: string; region: boolean }[]; body: Stmt[]; exported: boolean; line: number };
type RegionDef = { name: string; lane: "u8" | "i64"; size: bigint };
type FfiDef = { name: string; lib: string; sym: string; params: ("i64" | "nul" | "ro" | "mut")[] };
type Extern = { sym: string; arity: number; fp: { key: string; lane: "u8" | "i64"; size: bigint }[] };
type Module = {
  externs: Extern[];
  name: string; file: string; cap: string; uses: string[]; consts: Map<string, bigint>;
  regions: RegionDef[]; globals: string[]; data: Map<string, string>; ffis: FfiDef[]; funcs: FuncDef[];
};

class Parser {
  p = 0;
  constructor(public toks: Tok[], public file: string) {}
  get cur() { return this.toks[this.p]; }
  err(m: string): never { throw new Error(`${this.file}:${this.cur.line}: ${m} (near '${this.cur.v}')`); }
  is(v: string) { return this.cur.v === v && this.cur.t !== "str"; }
  eat(v: string) { if (this.is(v)) { this.p++; return true; } return false; }
  need(v: string) { if (!this.eat(v)) this.err(`expected '${v}'`); }
  id(): string { if (this.cur.t !== "id") this.err("expected identifier"); return this.toks[this.p++].v; }
  str(): string { if (this.cur.t !== "str") this.err("expected string"); return this.toks[this.p++].v; }
  num(): bigint { if (this.cur.t !== "num") this.err("expected number"); return this.toks[this.p++].n!; }

  parseModule(name: string, consts?: Map<string, bigint>, base?: Module): Module {
    const m: Module = base ?? { externs: [], name, file: this.file, cap: "NONE", uses: [], consts: consts ?? new Map(), regions: [], globals: [], data: new Map(), ffis: [], funcs: [] };
    while (this.cur.t !== "eof") this.decl(m);
    return m;
  }
  constExpr(m: Module): bigint {
    const e = this.expr();
    return evalConst(e, m);
  }
  decl(m: Module) {
    if (this.eat("cap")) { m.cap = ""; while (!this.is(";")) m.cap += this.toks[this.p++].v; this.need(";"); return; }
    if (this.eat("use")) { m.uses.push(this.str()); this.need(";"); return; }
    if (this.eat("include")) {
      const f = resolve(dirname(this.file), this.str()); this.need(";");
      new Parser(lex(readFileSync(f, "utf8"), f), f).parseModule(m.name, undefined, m); return;
    }
    if (this.eat("const")) { const n = this.id(); this.need("="); m.consts.set(n, this.constExpr(m)); this.need(";"); return; }
    if (this.eat("region")) {
      const n = this.id(); this.need(":"); const lane = this.id(); if (lane !== "u8" && lane !== "i64") this.err("lane must be u8 or i64");
      this.need("["); const size = this.constExpr(m); this.need("]"); this.need(";");
      m.regions.push({ name: n, lane, size }); return;
    }
    if (this.eat("extern")) {
      // extern func mod::name(arity) uses mod.reg:u8:4096, ...;   (module written in plain .rls, e.g. cli_help / cli_commands)
      this.need("func"); const sym = this.id(); this.need("("); const arity = Number(this.num()); this.need(")");
      const fp: Extern["fp"] = [];
      if (this.eat("uses")) do { const key = this.id(); this.need(":"); const lane = this.id() as "u8" | "i64"; this.need(":"); fp.push({ key, lane, size: this.num() }); } while (this.eat(","));
      this.need(";"); m.externs.push({ sym, arity, fp }); return;
    }
    if (this.eat("global")) { do { m.globals.push(this.id()); } while (this.eat(",")); this.need(";"); return; }
    if (this.eat("data")) { const n = this.id(); this.need("="); let s = this.str(); while (this.cur.t === "str") s += this.str(); m.data.set(n, s); this.need(";"); return; }
    if (this.eat("ffi")) {
      const n = this.id(); this.need("="); const lib = this.str(), sym = this.str(); this.need("(");
      const params: FfiDef["params"] = [];
      while (!this.is(")")) { const t = this.id(); if (!["i64", "nul", "ro", "mut"].includes(t)) this.err("ffi param kind"); params.push(t as any); if (!this.eat(",")) break; }
      this.need(")"); this.need("->"); this.id(); this.need(";");
      m.ffis.push({ name: n, lib, sym, params }); return;
    }
    let exported = false;
    if (this.eat("export")) exported = true;
    if (this.eat("func")) {
      const line = this.cur.line; const name = this.id(); this.need("(");
      const params: FuncDef["params"] = [];
      while (!this.is(")")) { const region = this.eat("@"); params.push({ name: this.id(), region }); if (!this.eat(",")) break; }
      this.need(")");
      const body = this.block();
      m.funcs.push({ name, params, body, exported, line }); return;
    }
    this.err("unexpected declaration");
  }
  block(): Stmt[] { this.need("{"); const out: Stmt[] = []; while (!this.is("}")) out.push(this.stmt()); this.need("}"); return out; }
  stmt(): Stmt {
    if (this.eat("let")) { const name = this.id(); let e: Expr | undefined; if (this.eat("=")) e = this.expr(); this.need(";"); return { k: "let", name, e }; }
    if (this.eat("if")) {
      this.need("("); const c = this.expr(); this.need(")"); const a = this.block(); let b: Stmt[] = [];
      if (this.eat("else")) b = this.is("if") ? [this.stmt()] : this.block();
      return { k: "if", c, a, b };
    }
    if (this.eat("while")) { this.need("("); const c = this.expr(); this.need(")"); return { k: "while", c, body: this.block() }; }
    if (this.eat("break")) { this.need(";"); return { k: "break" }; }
    if (this.eat("continue")) { this.need(";"); return { k: "continue" }; }
    if (this.eat("return")) { let e: Expr | undefined; if (!this.is(";")) e = this.expr(); this.need(";"); return { k: "ret", e }; }
    // assignment / store / expression statement
    const save = this.p;
    if (this.cur.t === "id") {
      const name = this.id();
      if (this.eat("=") ) { const e = this.expr(); this.need(";"); return { k: "set", name, e }; }
      for (const op of ["+", "-", "*", "|", "&", "^"]) {
        if (this.is(op) && this.toks[this.p + 1].v === "=") { this.p += 2; const e = this.expr(); this.need(";"); return { k: "set", name, e: { k: "bin", op, a: { k: "var", name }, b: e } }; }
      }
      if (this.eat("[")) {
        const i = this.expr(); this.need("]");
        if (this.eat("=")) { const e = this.expr(); this.need(";"); return { k: "store", reg: name, i, e }; }
        for (const op of ["+", "-", "|", "&", "^"]) {
          if (this.is(op) && this.toks[this.p + 1].v === "=") { this.p += 2; const e = this.expr(); this.need(";"); return { k: "store", reg: name, i, e: { k: "bin", op, a: { k: "idx", reg: name, i }, b: e } }; }
        }
      }
      this.p = save;
    }
    const e = this.expr(); this.need(";"); return { k: "expr", e };
  }
  // precedence climbing
  static PREC: Record<string, number> = { "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6, "<": 7, ">": 7, "<=": 7, ">=": 7, "<<": 8, ">>": 8, ">>s": 8, "+": 9, "-": 9, "*": 10, "/": 10, "%": 10 };
  expr(minp = 1): Expr {
    let a = this.unary();
    for (;;) {
      const op = this.cur.v; const pr = this.cur.t === "op" ? Parser.PREC[op] : undefined;
      if (pr === undefined || pr < minp) return a;
      // `x += ..` style compound ops are handled in stmt(); an '=' directly after is not an operator here
      if (this.toks[this.p + 1].v === "=" && ["+", "-", "*", "|", "&", "^"].includes(op)) return a;
      this.p++;
      const b = this.expr(pr + 1);
      a = { k: "bin", op, a, b };
    }
  }
  unary(): Expr {
    if (this.eat("-")) return { k: "un", op: "-", a: this.unary() };
    if (this.eat("!")) return { k: "un", op: "!", a: this.unary() };
    if (this.eat("~")) return { k: "un", op: "~", a: this.unary() };
    return this.primary();
  }
  primary(): Expr {
    if (this.eat("(")) { const e = this.expr(); this.need(")"); return e; }
    if (this.cur.t === "num") return { k: "num", v: this.num() };
    if (this.cur.t === "id") {
      const line = this.cur.line; const name = this.id();
      if (this.eat("(")) {
        const args: Arg[] = [];
        while (!this.is(")")) {
          if (this.eat("@")) args.push({ reg: this.id() });
          else if (this.cur.t === "str") args.push({ str: this.str() });
          else args.push({ e: this.expr() });
          if (!this.eat(",")) break;
        }
        this.need(")"); return { k: "call", name, args, line };
      }
      if (this.eat("[")) { const i = this.expr(); this.need("]"); return { k: "idx", reg: name, i }; }
      return { k: "var", name };
    }
    this.err("expected expression");
  }
}
function evalConst(e: Expr, m: Module): bigint {
  switch (e.k) {
    case "num": return e.v;
    case "var": { const v = m.consts.get(e.name); if (v === undefined) throw new Error(`unknown const ${e.name}`); return v; }
    case "un": { const a = evalConst(e.a, m); return e.op === "-" ? -a : e.op === "~" ? ~a : (a === 0n ? 1n : 0n); }
    case "bin": {
      const a = evalConst(e.a, m), b = evalConst(e.b, m);
      switch (e.op) { case "+": return a + b; case "-": return a - b; case "*": return a * b; case "/": return a / b; case "%": return a % b;
        case "<<": return a << b; case ">>": return a >> b; case "&": return a & b; case "|": return a | b; case "^": return a ^ b; }
    }
  }
  throw new Error("not a constant expression");
}

// ---------------------------------------------------------------- module analysis / codegen
export type Export = { name: string; arity: number; footprint: string[] };
export type RegionInfo = { key: string; lane: "u8" | "i64"; size: bigint };
export type Compiled = { mod: Module; rls: string; exports: Export[]; regionInfo: Map<string, RegionInfo>; localRegionKeys: string[]; capMask: string };

const SYS_ARITY: Record<string, number> = {};
const cache = new Map<string, Compiled>();

export function compileFile(file: string, libDirs: string[] = []): Compiled {
  file = resolve(file);
  const hit = cache.get(file); if (hit) return hit;
  const name = basename(file).replace(/\.rsl$/, "");
  const mod = new Parser(lex(readFileSync(file, "utf8"), file), file).parseModule(name);
  const deps = mod.uses.map((u) => compileFile(resolve(dirname(file), u), libDirs));
  const out = new Gen(mod, deps).run();
  cache.set(file, out);
  return out;
}

type Inst = { fid: number; def: FuncDef; regs: Map<string, string>; label: string; footprint: Set<string>; nodes: string[] };
const T = (id: number) => `\u0001${id}\u0002`;

class Gen {
  nodes: string[] = [];
  proofs: string[] = [];
  lines: string[] = [];
  regionKeys: string[] = [];              // slot -> key  "<mod>.<name>"
  regionInfo = new Map<string, RegionInfo>();
  slotOf = new Map<string, number>();
  localKeys: string[] = [];
  imports: { sym: string; fid: number; arity: number; footprint: string[] }[] = [];
  importedFuncs = new Map<string, number>(); // bare name -> fid  (also "<mod>::name")
  importedFp = new Map<number, string[]>();
  insts = new Map<string, Inst>();
  order: Inst[] = [];
  nextFid = 0;
  ffiIds = new Map<string, number>();
  dataIds = new Map<string, number>();    // literal text -> segment id
  dataList: string[] = [];
  helperFuncs: (() => void)[] = [];
  pending: Inst[] = [];
  tmp = 0;
  gSlot = new Map<string, number>();
  templates = new Map<string, FuncDef>();
  hasGlobals: boolean;

  constructor(public m: Module, public deps: Compiled[]) { this.hasGlobals = m.globals.length > 0; }

  fail(m: string): never { throw new Error(`${this.m.file}: ${m}`); }

  regionSlot(key: string, info?: RegionInfo): number {
    let s = this.slotOf.get(key);
    if (s === undefined) {
      s = this.regionKeys.length; if (s > 63) this.fail("more than 64 regions in one module (reduce imports)");
      this.regionKeys.push(key); this.slotOf.set(key, s);
      if (info) this.regionInfo.set(key, info);
    }
    return s;
  }

  run(): Compiled {
    const m = this.m;
    // 1. local regions (+ hidden globals region)
    const localRegs: RegionDef[] = [...m.regions];
    if (this.hasGlobals) localRegs.push({ name: "__g", lane: "i64", size: BigInt(Math.max(16, m.globals.length)) });
    for (const r of localRegs) {
      const key = `${m.name}.${r.name}`;
      this.regionSlot(key, { key, lane: r.lane, size: r.size }); this.localKeys.push(key);
    }
    m.globals.forEach((g, i) => this.gSlot.set(g, i));
    // 2. imports
    const seenRegion = new Set<string>(this.localKeys);
    let fid = 0;
    const synth = new Map<string, Compiled>();
    for (const x of m.externs) {
      const [mn, fnn] = x.sym.split("::");
      if (!synth.has(mn)) synth.set(mn, { mod: { name: mn } as any, rls: "", exports: [], regionInfo: new Map(), localRegionKeys: [], capMask: "" });
      const c = synth.get(mn)!; c.exports.push({ name: fnn, arity: x.arity, footprint: x.fp.map((r) => r.key) });
      for (const r of x.fp) c.regionInfo.set(r.key, { key: r.key, lane: r.lane, size: r.size });
    }
    const allDeps = [...this.deps, ...synth.values()];
    for (const d of allDeps) {
      for (const e of d.exports) {
        const id = fid++; this.imports.push({ sym: `${d.mod.name}::${e.name}`, fid: id, arity: e.arity, footprint: e.footprint });
        this.importedFuncs.set(e.name, id); this.importedFuncs.set(`${d.mod.name}::${e.name}`, id);
        this.importedFp.set(id, e.footprint);
        for (const k of e.footprint) { if (!this.regionInfo.has(k)) { const ri = d.regionInfo.get(k); if (!ri) this.fail(`missing region info ${k}`); this.regionSlot(k, ri); } }
      }
    }
    this.nextFid = fid;
    // 3. FFI ids
    m.ffis.forEach((f, i) => this.ffiIds.set(f.name, i));
    // 3b. hidden globals region: every module that has globals exports `__ginit`; the entry's `main` runs all of them first
    if (this.hasGlobals) m.funcs.unshift({ name: "__ginit", params: [], exported: true, line: 0, body: [{ k: "expr", e: { k: "call", name: "new", args: [{ reg: "__g" }, { e: { k: "num", v: 16n } }], line: 0 } }] });
    if (!m.funcs.some((f) => f.name === "main")) m.funcs.push({ name: "__libmain", params: [], exported: false, line: 0, body: [] });
    const mainDef = m.funcs.find((f) => f.name === "main");
    if (mainDef) {
      const inits: Stmt[] = [];
      for (const d of this.deps) if (d.exports.some((e) => e.name === "__ginit")) inits.push({ k: "expr", e: { k: "call", name: `${d.mod.name}::__ginit`, args: [], line: 0 } });
      if (this.hasGlobals) inits.push({ k: "expr", e: { k: "call", name: "__ginit", args: [], line: 0 } });
      mainDef.body.unshift(...inits);
    }
    // 4. instantiate every non-template function eagerly (exported + plain without region params); templates lazily
    for (const f of m.funcs) {
      if (f.params.some((p) => p.region)) this.templates.set(f.name, f);
    }
    const plain = m.funcs.filter((f) => !f.params.some((p) => p.region));
    // entry convention: the last plain func is main if named main (kept last in the file by the author)
    for (const f of plain) this.instance(f, new Map());
    // process pending instantiations (templates, helpers) until fixpoint
    this.drain();
    return this.finish();
  }

  instance(def: FuncDef, regs: Map<string, string>): Inst {
    const key = def.name + "|" + [...regs.entries()].map(([a, b]) => `${a}=${b}`).join(",");
    const hit = this.insts.get(key); if (hit) return hit;
    const label = regs.size ? def.name + "__" + [...regs.values()].map((v) => v.replace(/[^A-Za-z0-9]/g, "_")).join("_") : def.name;
    const inst: Inst = { fid: this.nextFid++, def, regs, label, footprint: new Set(), nodes: [] };
    this.insts.set(key, inst); this.order.push(inst); this.pending.push(inst);
    return inst;
  }
  drain() { while (this.pending.length) { const i = this.pending.shift()!; new FuncGen(this, i).gen(); } }

  dataSeg(text: string): number {
    let id = this.dataIds.get(text);
    if (id === undefined) { id = this.dataList.length; this.dataList.push(text); this.dataIds.set(text, id); }
    return id;
  }

  finish(): Compiled {
    const m = this.m;
    // footprint fixpoint over the (static) call graph
    let changed = true;
    while (changed) {
      changed = false;
      for (const i of this.order) {
        for (const callee of (i as any).calls as Set<Inst | number>) {
          const fp = typeof callee === "number" ? new Set(this.importedFp.get(callee) ?? []) : callee.footprint;
          for (const k of fp) if (!i.footprint.has(k)) { i.footprint.add(k); changed = true; }
        }
      }
    }
    // final function order: everything in creation order, the entry (`main`, else last plain func) last
    const entryI = (this.order.find((i) => i.def.name === "main" && i.regs.size === 0) ?? this.order.find((i) => i.def.name === "__libmain"))!;
    const finalOrder = [...this.order.filter((i) => i !== entryI), entryI];
    const nImp = this.imports.length;
    const fin = new Map<number, number>();
    finalOrder.forEach((i, ix) => fin.set(i.fid, nImp + ix));
    const F = (id: number) => (id < nImp ? id : fin.get(id)!);
    const L: string[] = [];
    L.push(`# GENERATED by scripts/v4/rulgen/rsl.ts from ${basename(m.file)} — do not edit by hand (RS-V4 #347).`);
    const capMask = m.cap.replace(/\s+/g, "");
    L.push(`cap ${capMask}`);
    for (const f of m.ffis) {
      const ps = f.params.length ? f.params.map((p) => ({ i64: "i64", nul: "ptr_nul", ro: "ptr_ro", mut: "ptr_mut" } as const)[p]).join(",") : "none";
      L.push(`ffi ${this.ffiIds.get(f.name)} lib="${f.lib}" sym="${f.sym}" params=${ps} ret=i64`);
    }
    // exports
    const exportsOut: Export[] = [];
    for (const k of this.localKeys) { L.push(`export region ${k} ${this.slotOf.get(k)}`); }
    for (const i of finalOrder) if (i.def.exported && i.regs.size === 0) {
      L.push(`export func ${m.name}::${i.def.name} ${F(i.fid)}`);
      exportsOut.push({ name: i.def.name, arity: i.def.params.length, footprint: [...i.footprint].sort() });
    }
    for (const im of this.imports) L.push(`import func ${im.sym} ${im.fid}`);
    for (const [k, s] of this.slotOf) { if (!this.localKeys.includes(k)) L.push(`import region ${k} ${s}`); }
    // proofs (all before data segs so numbering stays dense)
    let pk = 1;
    for (let s = 0; s < this.regionKeys.length; s++) {
      const ri = this.regionInfo.get(this.regionKeys[s])!;
      L.push(`proof ${pk++} rule=region_decl target=${s} lo=0 hi=${ri.size} witness=${ri.lane}:plain`);
    }
    const sig = (arity: number) => arity === 0 ? "lo=0 hi=0" : `lo=${arity} hi=${Array(arity).fill("i64").join(",")}`;
    for (const im of this.imports) L.push(`proof ${pk++} rule=func_sig target=${im.fid} ${sig(im.arity)} witness=i64`);
    for (const i of finalOrder) L.push(`proof ${pk++} rule=func_sig target=${F(i.fid)} ${sig(i.def.params.filter((p) => !p.region).length)} witness=i64`);
    const eff = (fid: number, fp: string[]) => {
      if (fp.length === 0) L.push(`proof ${pk++} rule=func_region_effect func=${fid} slot=none pre=owned post=owned`);
      for (const k of fp) L.push(`proof ${pk++} rule=func_region_effect func=${fid} slot=${this.slotOf.get(k)} pre=owned post=owned`);
    };
    for (const im of this.imports) eff(im.fid, im.footprint);
    for (const i of finalOrder) eff(F(i.fid), [...i.footprint].sort());
    this.dataList.forEach((t, id) => {
      const hex = Buffer.from(t, "latin1").toString("hex");
      L.push(`data seg ${id} hex "${hex.length ? hex : "00"}"`);
    });
    for (const i of finalOrder) L.push(...i.nodes);
    L.push(`output $fn_${entryI.label}`);
    const rls = L.join("\n").replace(/\u0001(\d+)\u0002/g, (_, d) => String(F(Number(d)))) + "\n";
    return { mod: m, rls, exports: exportsOut, regionInfo: this.regionInfo, localRegionKeys: this.localKeys, capMask };
  }
}

// ---------------------------------------------------------------- per-function generator
type V = { n: string; mask: boolean };
class FuncGen {
  g: Gen; inst: Inst; def: FuncDef;
  vars = new Map<string, number>();
  nextSlot = 0;
  frames: ("if" | "block" | "loop")[] = [];
  loopStack: { blockDepth: number; loopDepth: number }[] = [];
  calls = new Set<Inst | number>();
  constructor(g: Gen, inst: Inst) { this.g = g; this.inst = inst; this.def = inst.def; (inst as any).calls = this.calls; }

  n(op: string, lane: string, fields: string): string {
    const name = `${this.def.name}_${this.inst.fid}_${this.g.tmp++}`;
    this.inst.nodes.push(`node $${name} = ${op} ${lane} ${fields}`.trimEnd());
    return name;
  }
    fail(m: string): never { throw new Error(`${this.g.m.file}: in func ${this.def.name}: ${m}`); }

  region(name: string): { key: string; slot: number; lane: "u8" | "i64" } {
    const key = this.inst.regs.get(name) ?? (name.includes(".") ? name : `${this.g.m.name}.${name}`);
    const info = this.g.regionInfo.get(key);
    const slot = this.g.slotOf.get(key);
    if (!info || slot === undefined) this.fail(`unknown region '${name}'`);
    this.inst.footprint.add(key);
    return { key, slot: slot!, lane: info!.lane };
  }

  gen() {
    const d = this.def;
    this.inst.nodes.push(`# ${this.inst.label}`);
    const fnLabel = `fn_${this.inst.label}`;
    this.inst.nodes.push(`node $${fnLabel} = Func i64x1 a=${T(this.inst.fid)} b=0`);
    const ints = d.params.filter((p) => !p.region);
    ints.forEach((p, i) => this.vars.set(p.name, i)); this.nextSlot = ints.length;
    // collect local declarations first so every slot is initialised at entry
    const decls: string[] = [];
    const walk = (ss: Stmt[]) => { for (const s of ss) { if (s.k === "let") decls.push(s.name); else if (s.k === "if") { walk(s.a); walk(s.b); } else if (s.k === "while") walk(s.body); } };
    walk(d.body);
    for (const nm of decls) { if (!this.vars.has(nm)) { if (this.nextSlot > 63) this.fail("more than 64 locals"); this.vars.set(nm, this.nextSlot++); } }
    if (ints.length > 4) this.fail("max 4 integer params (use globals or regions)");
    if (this.nextSlot > ints.length) {
      const z = this.n("ConstI64", "i64x1", "const_i64=0");
      for (let s = ints.length; s < this.nextSlot; s++) this.n("LocalSet", "i64x1", `a=${s} b=$${z}`);
    }
    this.block(d.body);
    const z = this.n("ConstI64", "i64x1", "const_i64=0");
    this.inst.nodes.push(`node $end_${this.inst.label} = End i64x1 a=$${z} b=1`);
  }

  block(ss: Stmt[]) { for (const s of ss) this.stmt(s); }
  zero(): string { return this.n("ConstI64", "i64x1", "const_i64=0"); }

  stmt(s: Stmt) {
    switch (s.k) {
      case "let": if (s.e) { const v = this.val(s.e); this.n("LocalSet", "i64x1", `a=${this.vars.get(s.name)} b=$${v}`); } break;
      case "set": {
        const slot = this.vars.get(s.name);
        const gi = this.g.gSlot.get(s.name);
        if (slot !== undefined) { const v = this.val(s.e); this.n("LocalSet", "i64x1", `a=${slot} b=$${v}`); }
        else if (gi !== undefined) { const r = this.region("__g"); const v = this.val(s.e); const i = this.c(BigInt(gi)); this.n("RegionStore", "i64x1", `a=${r.slot} b=$${i} c=$${v}`); }
        else this.fail(`unknown variable '${s.name}'`);
        break;
      }
      case "store": {
        const r = this.region(s.reg); const i = this.val(s.i); const v = this.val(s.e);
        if (r.lane === "u8") { const cv = this.n("Cast", "u8x1", `a=$${v} b=0`); this.n("RegionStore", "u8x1", `a=${r.slot} b=$${i} c=$${cv}`); }
        else this.n("RegionStore", "i64x1", `a=${r.slot} b=$${i} c=$${v}`);
        break;
      }
      case "if": {
        const c = this.mask(s.c);
        this.n("If", "i64x1", `a=$${c} b=0`); this.frames.push("if");
        this.block(s.a);
        if (s.b.length) { this.n("Else", "i64x1", "a=0 b=0"); this.block(s.b); }
        this.frames.pop(); this.n("End", "i64x1", "a=0 b=0");
        break;
      }
      case "while": {
        this.n("Block", "i64x1", "a=0 b=0"); this.frames.push("block");
        this.n("Loop", "i64x1", "proof=0 a=0 b=0"); this.frames.push("loop");
        const c = this.mask(s.c); const nc = this.n("MaskNot", "maskx1", `a=$${c} b=0`);
        this.n("BrIf", "i64x1", `a=$${nc} b=${this.frames.length - 1 - this.frames.lastIndexOf("block")}`);
        this.loopStack.push({ blockDepth: this.frames.length, loopDepth: this.frames.length });
        this.block(s.body);
        this.loopStack.pop();
        this.n("Br", "i64x1", "a=0 b=0"); // back edge (innermost frame is the loop here)
        this.frames.pop(); this.n("End", "i64x1", "a=0 b=0");
        this.frames.pop(); this.n("End", "i64x1", "a=0 b=0");
        break;
      }
      case "break": case "continue": {
        if (!this.loopStack.length) this.fail("break/continue outside loop");
        const ls = this.loopStack[this.loopStack.length - 1];
        // frames: [..., block, loop, ...inner]; depth of loop = frames.length-1 - idx(loop)
        let li = -1; for (let i = this.frames.length - 1; i >= 0; i--) if (this.frames[i] === "loop") { li = i; break; }
        // the nearest enclosing loop is the one matching the loopStack top (nested ifs only add frames above it)
        const target = s.k === "break" ? li - 1 : li;
        this.n("Br", "i64x1", `a=${this.frames.length - 1 - target} b=0`);
        void ls; break;
      }
      case "ret": { const v = s.e ? this.val(s.e) : this.zero(); this.n("Return", "i64x1", `a=$${v} b=0`); break; }
      case "expr": this.val(s.e); break;
    }
  }

  c(v: bigint): string { return this.n("ConstI64", "i64x1", `const_i64=${v}`); }

  // value as i64 node
  val(e: Expr): string {
    const v = this.ex(e);
    if (v.mask) return this.n("Cast", "i64x1", `a=$${v.n} b=0`);
    return v.n;
  }
  mask(e: Expr): string {
    const v = this.ex(e);
    if (v.mask) return v.n;
    const z = this.zero(); const eq = this.n("CmpEq", "maskx1", `a=$${v.n} b=$${z}`);
    return this.n("MaskNot", "maskx1", `a=$${eq} b=0`);
  }

  ex(e: Expr): V {
    switch (e.k) {
      case "num": return { n: this.c(e.v), mask: false };
      case "var": {
        const slot = this.vars.get(e.name);
        if (slot !== undefined) return { n: this.n("LocalGet", "i64x1", `a=${slot} b=0`), mask: false };
        const gi = this.g.gSlot.get(e.name);
        if (gi !== undefined) { const r = this.region("__g"); const i = this.c(BigInt(gi)); return { n: this.n("RegionLoad", "i64x1", `a=${r.slot} b=$${i}`), mask: false }; }
        const cv = this.g.m.consts.get(e.name);
        if (cv !== undefined) return { n: this.c(cv), mask: false };
        this.fail(`unknown name '${e.name}'`);
      }
      case "idx": {
        const r = this.region(e.reg); const i = this.val(e.i);
        if (r.lane === "u8") { const b = this.n("RegionLoad", "u8x1", `a=${r.slot} b=$${i}`); return { n: this.n("Cast", "i64x1", `a=$${b} b=0`), mask: false }; }
        return { n: this.n("RegionLoad", "i64x1", `a=${r.slot} b=$${i}`), mask: false };
      }
      case "un": {
        if (e.op === "-") { const z = this.zero(); const a = this.val(e.a); return { n: this.n("Sub", "i64x1", `a=$${z} b=$${a}`), mask: false }; }
        if (e.op === "~") { const a = this.val(e.a); const m1 = this.c(-1n); return { n: this.n("BitXor", "i64x1", `a=$${a} b=$${m1}`), mask: false }; }
        const a = this.mask(e.a); return { n: this.n("MaskNot", "maskx1", `a=$${a} b=0`), mask: true };
      }
      case "bin": return this.bin(e);
      case "call": return { n: this.call(e), mask: false };
    }
  }

  bin(e: { op: string; a: Expr; b: Expr }): V {
    const op = e.op;
    if (op === "&&" || op === "||") {
      const a = this.mask(e.a), b = this.mask(e.b);
      return { n: this.n(op === "&&" ? "MaskAnd" : "MaskOr", "maskx1", `a=$${a} b=$${b}`), mask: true };
    }
    const a = this.val(e.a), b = this.val(e.b);
    const arith: Record<string, string> = { "+": "Add", "-": "Sub", "*": "Mul", "/": "Div", "%": "Rem", "&": "BitAnd", "|": "BitOr", "^": "BitXor", "<<": "Shl", ">>": "ShrU", ">>s": "ShrS" };
    if (arith[op]) return { n: this.n(arith[op], "i64x1", `a=$${a} b=$${b}`), mask: false };
    const cmp = (o: string, x: string, y: string) => this.n(o, "maskx1", `a=$${x} b=$${y}`);
    switch (op) {
      case "==": return { n: cmp("CmpEq", a, b), mask: true };
      case "!=": return { n: this.n("MaskNot", "maskx1", `a=$${cmp("CmpEq", a, b)} b=0`), mask: true };
      case "<": return { n: cmp("CmpLt", a, b), mask: true };
      case ">": return { n: cmp("CmpGt", a, b), mask: true };
      case "<=": return { n: this.n("MaskNot", "maskx1", `a=$${cmp("CmpGt", a, b)} b=0`), mask: true };
      case ">=": return { n: this.n("MaskNot", "maskx1", `a=$${cmp("CmpLt", a, b)} b=0`), mask: true };
    }
    this.fail(`bad operator ${op}`);
  }

  // --- argument helpers
  ints(args: Arg[], n: number, name: string): string[] {
    if (args.length !== n) this.fail(`${name}() takes ${n} arguments, got ${args.length}`);
    return args.map((a) => { if (!a.e) this.fail(`${name}(): integer argument expected`); return this.val(a.e!); });
  }
  reg(a: Arg, name: string) { if (!a.reg) this.fail(`${name}(): '@region' argument expected`); return this.region(a.reg!); }

  call(e: { name: string; args: Arg[] }): string {
    const { name, args } = e; const A = args;
    const I = (arg: Arg) => this.val(arg.e!);
    switch (name) {
      case "len": { const r = this.reg(A[0], name); return this.n("RegionLen", "i64x1", `a=${r.slot} b=0`); }
      case "new": { const r = this.reg(A[0], name); const nn = I(A[1]); this.n("RegionNew", r.lane === "u8" ? "u8x1" : "i64x1", `a=${r.slot} b=$${nn}`); return this.zero(); }
      case "grow": { const r = this.reg(A[0], name); const nn = I(A[1]); return this.n("RegionGrow", "i64x1", `a=${r.slot} b=$${nn}`); }
      case "lit_len": { if (A.length !== 1 || A[0].str === undefined) this.fail("lit_len(\"s\")"); return this.c(BigInt(Buffer.from(A[0].str!, "latin1").length)); }
      case "copy_lit": {
        const r = this.reg(A[0], name); const off = I(A[1]); if (A[2].str === undefined) this.fail("copy_lit(@r, off, \"s\")");
        const seg = this.g.dataSeg(A[2].str); const h = this.helper("cl", r.key, seg);
        this.calls.add(h); return this.emitCall(h.fid, [off]);
      }
      case "eq_lit": {
        const r = this.reg(A[0], name); const off = I(A[1]); const ln = I(A[2]); if (A[3].str === undefined) this.fail("eq_lit(@r, off, len, \"s\")");
        const seg = this.g.dataSeg(A[3].str); const h = this.helper("eq", r.key, seg);
        this.calls.add(h); return this.emitCall(h.fid, [off, ln]);
      }
      case "sys_argc": return this.n("SysArgc", "i64x1", "a=0 b=0");
      case "sys_argv": { const i = I(A[0]); const r = this.reg(A[1], name); const off = I(A[2]), mx = I(A[3]); return this.n("SysArgv", "i64x1", `a=$${i} b=${r.slot} c=$${off} d=$${mx}`); }
      case "sys_read": case "sys_write": { const fd = I(A[0]); const r = this.reg(A[1], name); const off = I(A[2]), ln = I(A[3]); return this.n(name === "sys_read" ? "SysRead" : "SysWrite", "i64x1", `a=$${fd} b=${r.slot} c=$${off} d=$${ln}`); }
      case "sys_close": { const fd = I(A[0]); return this.n("SysClose", "i64x1", `a=$${fd} b=0`); }
      case "sys_exit": { const c = I(A[0]); return this.n("SysExit", "i64x1", `a=$${c} b=0`); }
      case "sys_open": {
        const r = this.reg(A[0], name); const off = I(A[1]), ln = I(A[2]), fl = I(A[3]), md = I(A[4]);
        const dirfd = this.c(-100n);
        this.n("CallArg", "i64x1", `a=$${off} b=$${ln} c=$${fl} d=$${md}`);
        return this.n("SysOpenAt", "i64x1", `a=$${dirfd} b=${r.slot}`);
      }
      case "sys_stat": {
        const r = this.reg(A[0], name); const off = I(A[1]), ln = I(A[2]); const o = this.reg(A[3], name); const oo = I(A[4]);
        const fl = this.zero(); const dirfd = this.c(-100n);
        this.n("CallArg", "i64x1", `a=$${off} b=$${ln} c=$${fl}`);
        return this.n("SysStat", "i64x1", `a=$${dirfd} b=${r.slot} c=${o.slot} d=$${oo}`);
      }
      case "sys_clock": { const c = I(A[0]); return this.n("SysClockGettime", "i64x1", `a=$${c} b=0`); }
      case "sys_socket": { const d = I(A[0]), t = I(A[1]), f = I(A[2]); return this.n("SysSocket", "i64x1", `a=$${d} b=$${t} c=$${f}`); }
      case "sys_setsockopt": { const fd = I(A[0]), o = I(A[1]), v = I(A[2]); return this.n("SysSetsockopt", "i64x1", `a=$${fd} b=$${o} c=$${v}`); }
      case "sys_connect": { const fd = I(A[0]); const r = this.reg(A[1], name); const off = I(A[2]), ln = I(A[3]); return this.n("SysConnect", "i64x1", `a=$${fd} b=${r.slot} c=$${off} d=$${ln}`); }
      case "sys_epoll_create": { const z = this.zero(); return this.n("SysEpollCreate", "i64x1", `a=$${z} b=0`); }
      case "sys_epoll_ctl": { const ep = I(A[0]), op = I(A[1]), fd = I(A[2]), ev = I(A[3]); const tok = this.zero(); this.n("CallArg", "i64x1", `a=$${ev} b=$${tok}`); return this.n("SysEpollCtl", "i64x1", `a=$${ep} b=$${op} c=$${fd}`); }
      case "sys_epoll_wait": { const ep = I(A[0]); const r = this.reg(A[1], name); const off = I(A[2]), mx = I(A[3]), to = I(A[4]); this.n("CallArg", "i64x1", `a=$${mx} b=$${to}`); return this.n("SysEpollWait", "i64x1", `a=$${ep} b=${r.slot} c=$${off}`); }
    }
    // FFI
    const fid = this.g.ffiIds.get(name);
    if (fid !== undefined) return this.ffiCall(this.g.m.ffis[fid], fid, A);
    // user function
    return this.userCall(name, A);
  }

  helper(kind: "cl" | "eq", regKey: string, seg: number): Inst {
    const name = `__${kind}_${seg}`;
    const def: FuncDef = kind === "cl"
      ? { name, params: [{ name: "off", region: false }], exported: false, line: 0, body: [] }
      : { name, params: [{ name: "off", region: false }, { name: "len", region: false }], exported: false, line: 0, body: [] };
    const regs = new Map([["r", regKey]]);
    const key = def.name + "|r=" + regKey;
    const hit = this.g.insts.get(key); if (hit) return hit;
    const i = this.g.instance(def, regs);
    // synthesise the body directly
    const text = this.g.dataList[seg]; const nlen = Buffer.from(text, "latin1").length;
    const s = `
    ${kind === "cl"
      ? `let i = 0; while (i < ${nlen}) { r[off + i] = __lit(${seg}, i); i = i + 1; } return off + ${nlen};`
      : `if (len != ${nlen}) { return 0; } let i = 0; while (i < ${nlen}) { if (r[off + i] != __lit(${seg}, i)) { return 0; } i = i + 1; } return 1;`}`;
    const p = new Parser(lex(`func __x() { ${s} }`, "<helper>"), "<helper>");
    const mm = p.parseModule("h");
    def.body = mm.funcs[0].body;
    return i;
  }

  emitCall(fid: number, args: string[]): string {
    if (args.length > 4) this.fail("calls take at most 4 arguments");
    const b = args[0] ?? "none", c = args[1] ?? "none";
    if (args.length > 2) this.n("CallArg", "i64x1", `a=$${args[2]} b=${args[3] ? "$" + args[3] : "none"}`);
    return this.n("Call", "i64x1", `a=${T(fid)} b=${b === "none" ? "none" : "$" + b} c=${c === "none" ? "none" : "$" + c}`);
  }

  userCall(name: string, A: Arg[]): string {
    const imp = name === "__ginit" ? undefined : this.g.importedFuncs.get(name); // own __ginit must not resolve to an imported module's
    if (imp !== undefined) { this.calls.add(imp); return this.emitCall(imp, this.ints(A, this.g.imports.find((x) => x.fid === imp)!.arity, name)); }
    const tpl = this.g.templates.get(name);
    if (tpl) {
      const regs = new Map<string, string>(); const ints: Arg[] = [];
      if (A.length !== tpl.params.length) this.fail(`${name}() takes ${tpl.params.length} arguments`);
      tpl.params.forEach((p, i) => {
        if (p.region) { if (!A[i].reg) this.fail(`${name}(): argument ${i + 1} must be @region`); const rn = A[i].reg!; const key = this.inst.regs.get(rn) ?? (rn.includes(".") ? rn : `${this.g.m.name}.${rn}`); regs.set(p.name, key); }
        else ints.push(A[i]);
      });
      const inst = this.g.instance(tpl, regs); this.calls.add(inst);
      return this.emitCall(inst.fid, ints.map((a) => this.val(a.e!)));
    }
    const plain = this.g.m.funcs.find((f) => f.name === name && !f.params.some((p) => p.region));
    if (!plain) this.fail(`unknown function '${name}'`);
    const inst = this.g.instance(plain!, new Map()); this.calls.add(inst);
    if (A.length !== plain!.params.length) this.fail(`${name}() takes ${plain!.params.length} arguments`);
    return this.emitCall(inst.fid, this.ints(A, A.length, name));
  }

  ffiCall(f: FfiDef, id: number, A: Arg[]): string {
    // pass 1: evaluate every argument expression (offsets/lengths/ints) before any region lease starts
    type P = { kind: string; v?: string; r?: { slot: number; lane: string }; off?: string; ln?: string };
    const ps: P[] = []; let ai = 0;
    for (const kind of f.params) {
      if (kind === "i64") { if (!A[ai]?.e) this.fail(`${f.name}(): integer expected`); ps.push({ kind, v: this.val(A[ai++].e!) }); }
      else {
        const ra = A[ai++], oa = A[ai++], la = A[ai++];
        if (!ra?.reg || !oa?.e || !la?.e) this.fail(`${f.name}(): '@region, off, len' expected`);
        const r = this.region(ra.reg!); ps.push({ kind, r, off: this.val(oa.e!), ln: this.val(la.e!) });
      }
    }
    if (ai !== A.length) this.fail(`${f.name}(): too many arguments`);
    // lease each distinct region once (read lease) for ro/nul; `mut` regions are not leased
    const leased: { slot: number; lane: string }[] = [];
    for (const p of ps) if ((p.kind === "ro" || p.kind === "nul") && !leased.some((l) => l.slot === p.r!.slot)) {
      this.n("RegionLease", p.r!.lane === "u8" ? "u8x1" : "i64x1", `a=${p.r!.slot} b=0`); leased.push(p.r!);
    }
    const ops: string[] = [];
    for (const p of ps) {
      if (p.kind === "i64") ops.push(p.v!);
      else ops.push(this.n("FfiBuf", "i64x1", `a=${p.r!.slot} b=ptr_${p.kind} c=$${p.off} d=$${p.ln}`));
    }
    if (ops.length > 3) this.n("CallArg", "i64x1", `proof=1 a=$${ops[3]} b=${ops[4] ? "$" + ops[4] : "none"} c=${ops[5] ? "$" + ops[5] : "none"}`);
    const r = this.n("FfiCall", "i64x1", `a=${id} b=${ops[0] ? "$" + ops[0] : "none"} c=${ops[1] ? "$" + ops[1] : "none"} d=${ops[2] ? "$" + ops[2] : "none"}`);
    for (const l of leased.reverse()) this.n("RegionEndLease", l.lane === "u8" ? "u8x1" : "i64x1", `a=${l.slot} b=0`);
    return r;
  }
}

// `__lit(seg, i)` builtin: one byte of a data segment
const origCall = (FuncGen.prototype as any).call;
(FuncGen.prototype as any).call = function (this: FuncGen, e: { name: string; args: Arg[] }) {
  if (e.name === "__lit") {
    const seg = (e.args[0].e as any).v as bigint; const i = this.val(e.args[1].e!);
    const b = this.n("ConstDataLoad", "u8x1", `a=${seg} b=$${i}`);
    return this.n("Cast", "i64x1", `a=$${b} b=0`);
  }
  if (e.name === "dbyte" || e.name === "dlen") {
    const nm = (e.args[0].e as any)?.name as string; const txt = this.g.m.data.get(nm);
    if (txt === undefined) this.fail(`unknown data '${nm}'`);
    const seg = this.g.dataSeg(txt!);
    if (e.name === "dlen") return this.c(BigInt(Buffer.from(txt!, "latin1").length));
    const i = this.val(e.args[1].e!);
    const b = this.n("ConstDataLoad", "u8x1", `a=${seg} b=$${i}`);
    return this.n("Cast", "i64x1", `a=$${b} b=0`);
  }
  return origCall.call(this, e);
};

// ---------------------------------------------------------------- CLI
if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const files = args.filter((a) => !a.startsWith("--"));
  if (files.length < 1) { console.error("usage: rsl.ts <in.rsl> [more.rsl ...] [--check]"); process.exit(2); }
  let bad = 0;
  for (const f of files) {
    const c = compileFile(f);
    const out = f.replace(/\.rsl$/, ".rls");
    if (check) {
      let cur = ""; try { cur = readFileSync(out, "utf8"); } catch {}
      if (cur !== c.rls) { console.error(`stale: ${out} differs from ${f}`); bad++; }
    } else { writeFileSync(out, c.rls); console.error(`wrote ${out}`); }
  }
  process.exit(bad ? 1 : 0);
}
