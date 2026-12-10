//! RS-V4 #133 (part A): the `db` Rul module (`CAP_FFI`): SQLite through the C-ABI FFI.
//!
//! Work in progress: this file currently holds the FFI feasibility smoke test.

#[cfg(test)]
#[allow(unsafe_code)]
mod tests {
    use crate::gen::{base, JOUT, ST};
    use crate::ir::{Module, Ptr};
    use crate::ops::{define_entry, define_io};
    use crate::rt::{build, ojs, sb_close, sb_lit, sb_open, sget, soff, slen};
    use rul::bytecode::{CAP_FFI, CAP_NONE};

    type Res<T> = Result<T, Box<dyn std::error::Error>>;

    fn smoke_module() -> Res<String> {
        let mut m = Module::new();
        m.cap("FFI");
        m.reserve_proof_one();
        let open = m.ffi("libsqlite3.so.0", "sqlite3_open_v2", "ptr_nul,ptr_mut,i64,ptr_ro");
        let prep = m.ffi(
            "libsqlite3.so.0",
            "sqlite3_prepare_v2",
            "i64,ptr_ro,i64,ptr_mut,ptr_ro",
        );
        let bind = m.ffi(
            "libsqlite3.so.0",
            "sqlite3_bind_text",
            "i64,i64,ptr_ro,i64,i64",
        );
        let step = m.ffi("libsqlite3.so.0", "sqlite3_step", "i64");
        let ctext = m.ffi("libsqlite3.so.0", "sqlite3_column_text", "i64,i64");
        let cbytes = m.ffi("libsqlite3.so.0", "sqlite3_column_bytes", "i64,i64");
        let memcpy = m.ffi("libc.so.6", "memcpy", "ptr_mut,i64,i64");
        let j = base(&mut m);
        let rt = build(&mut m, j)?;
        let io = define_io(&mut m, &rt)?;
        let op = m.declare("op_smoke", 0, "-> 0");
        m.define(op, |f| {
            let z = f.c(0);
            let name = sget(f, &rt, z, "name")?;
            // ":memory:\0"
            let st = sb_open(f)?;
            sb_lit(f, &rt, ":memory:")?;
            let zero = f.c(0);
            f.call(rt.sb_b, &[zero])?;
            let path = sb_close(f, st);
            let po = soff(f, path);
            let pl = slen(f, path);
            // open
            f.lease(JOUT);
            let p = f.ffi_buf(JOUT, Ptr::Nul, po, pl);
            let one = f.c(1);
            let w60 = f.c(60);
            let out = f.ffi_buf(ST, Ptr::Mut, w60, one);
            let flags = f.c(6);
            let nul = f.ffi_null(JOUT, Ptr::Ro);
            let _rc = f.ffi_call(open, &[p, out, flags, nul])?;
            f.end_lease(JOUT);
            let db = f.ld64k(ST, 60);
            // prepare
            let st2 = sb_open(f)?;
            sb_lit(f, &rt, "SELECT 'H\u{e1} '||?1")?;
            let sql = sb_close(f, st2);
            let so = soff(f, sql);
            let sl = slen(f, sql);
            f.lease(JOUT);
            let sp = f.ffi_buf(JOUT, Ptr::Ro, so, sl);
            let w61 = f.c(61);
            let o2 = f.ffi_buf(ST, Ptr::Mut, w61, one);
            let n = f.ffi_null(JOUT, Ptr::Ro);
            let _ = f.ffi_call(prep, &[db, sp, sl, o2, n])?;
            f.end_lease(JOUT);
            let stmt = f.ld64k(ST, 61);
            // bind ?1 = name
            let no = soff(f, name);
            let nl = slen(f, name);
            f.lease(JOUT);
            let nb = f.ffi_buf(JOUT, Ptr::Ro, no, nl);
            let idx = f.c(1);
            let tr = f.c(-1);
            let _ = f.ffi_call(bind, &[stmt, idx, nb, nl, tr])?;
            f.end_lease(JOUT);
            let _ = f.ffi_call(step, &[stmt])?;
            let z0 = f.c(0);
            let ptr = f.ffi_call(ctext, &[stmt, z0])?;
            let len = f.ffi_call(cbytes, &[stmt, z0])?;
            // copy into the bump area of JOUT
            let st3 = sb_open(f)?;
            let cur = f.ld64k(ST, crate::rt::W_BUMP);
            let dst = f.ffi_buf(JOUT, Ptr::Mut, cur, len);
            let _ = f.ffi_call(memcpy, &[dst, ptr, len])?;
            let nb2 = f.add(cur, len);
            f.st64k(ST, crate::rt::W_BUMP, nb2);
            let s = sb_close(f, st3);
            ojs(f, &rt, s)?;
            Ok(f.c(0))
        })?;
        define_entry(&mut m, &rt, io, "db_smoke", "rustsale_db_smoke", "op", &[("smoke", op)])?;
        Ok(m.render()?)
    }

    #[test]
    fn ffi_smoke_links_and_runs() -> Res<()> {
        let rls = smoke_module()?;
        if let Ok(p) = std::env::var("DB_SMOKE_OUT") {
            std::fs::write(p, &rls)?;
        }
        let json = rul::transpiler::assemble_rls(rul::mcp_catalog::STDLIB_JSON_TAPE_RLS)?;
        let dbm = rul::transpiler::assemble_rls(&rls)?;
        assert_eq!(dbm.capability_mask, CAP_FFI, "module cap");
        let linked = rul::linker::link_shared_modules(&[json, dbm], Some(CAP_FFI))?;
        let (elf, _) = rul::aot::compile_shared_lib_elf64_bytes(&linked.program)?;
        let _ = CAP_NONE;
        let path = std::env::temp_dir().join(format!("rul-db-smoke-{}.so", std::process::id()));
        std::fs::write(&path, &elf)?;
        #[repr(C)]
        struct Sl {
            ptr: *const std::ffi::c_void,
            n: usize,
        }
        #[repr(C)]
        struct SlM {
            ptr: *mut std::ffi::c_void,
            n: usize,
        }
        #[repr(C)]
        struct Res {
            status: i32,
            reserved: u32,
            bits: u64,
        }
        // SAFETY: test-only; the image was just produced by the Rul AOT backend.
        let lib = unsafe { libloading::Library::new(&path) };
        std::fs::remove_file(&path)?;
        let lib = lib?;
        type F = unsafe extern "C" fn(*const Sl, *mut SlM) -> Res;
        // SAFETY: the export is declared `buf_ro(0),buf_mut(1) ret=i64`.
        let f: libloading::Symbol<'_, F> = unsafe { lib.get(b"rustsale_db_smoke\0") }?;
        let req = br#"{"op":"smoke","name":"World"}"#;
        let mut out = vec![0u8; 4096];
        let ro = Sl {
            ptr: req.as_ptr().cast(),
            n: req.len(),
        };
        let mut rw = SlM {
            ptr: out.as_mut_ptr().cast(),
            n: out.len(),
        };
        // SAFETY: `ro` / `rw` describe live buffers for the whole call.
        let r = unsafe { f(&ro, &mut rw) };
        let n = usize::try_from(r.bits.cast_signed()).unwrap_or(0);
        let text = String::from_utf8_lossy(out.get(..n).unwrap_or_default()).into_owned();
        assert_eq!(r.status, 0, "status; bits={}", r.bits.cast_signed());
        assert_eq!(text, "\"H\u{e1} World\"", "output");
        Ok(())
    }
}
