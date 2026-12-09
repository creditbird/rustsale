//! The IR links with the stdlib `json_tape` and calls through a `buf_ro`/`buf_mut` C export.
use rustsale_rul_conversations::gen::{base, IN, JSRC, OUT};
use rustsale_rul_conversations::ir::{CExport, Elem, Module};
use rustsale_rul_conversations::plugin::{compile_linked, Call};

#[test]
fn json_tape_links_with_c_export() -> Result<(), Box<dyn std::error::Error>> {
    let mut m = Module::new();
    let j = base(&mut m);
    let f = m.declare("smoke", 0, "-> node count");
    m.define(f, |b| {
        let n = b.rlen(IN);
        b.rnew(JSRC, Elem::U8, n);
        let zero = b.c(0);
        b.for_range(zero, n, |b, i, _| {
            let iv = b.get(i);
            let x = b.ld8(IN, iv);
            b.st8(JSRC, iv, x);
            Ok(())
        })?;
        b.call(j.init, &[])?;
        let n2 = b.rlen(IN);
        let r = b.call(j.parse, &[n2])?;
        let z = b.c(0);
        b.st8(OUT, z, r);
        let mut k = 1i64;
        for node in 0..4i64 {
            for f in [j.kind, j.off, j.len, j.next] {
                let nv = b.c(node);
                let v = b.call(f, &[nv])?;
                let kv = b.c(k);
                b.st8(OUT, kv, v);
                k += 1;
            }
        }
        Ok(b.c(k))
    })?;
    m.c_export(CExport {
        fid: f,
        sym: "smoke",
        params: "buf_ro(0),buf_mut(1)",
    });
    let rls = m.render()?;
    let img = compile_linked(&rls)?;
    let dir = std::env::temp_dir();
    let lib = img.load(&dir)?;
    let r = lib.call_ro_mut("smoke", br#"{"a":[1,2,"x"]}"#, 32)?;
    println!("smoke result: {r:?}");
    assert!(matches!(r, Call::Ok(_)));
    Ok(())
}
