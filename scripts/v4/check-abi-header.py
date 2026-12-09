#!/usr/bin/env python3
"""Fails when the compiled Rul libraries export a function the committed header does not declare
with the same signature (parameter names ignored).

usage: check-abi-header.py <rustsale_core.h> <generated.h> [<generated.h> ...]
"""
import re
import sys

DECL = re.compile(r"rul_abi_result_t\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*;")


def strip_comments(text: str) -> str:
    return re.sub(r"/\*.*?\*/", " ", text, flags=re.S)


def normalize_params(params: str) -> tuple:
    params = " ".join(params.split())
    if params in ("", "void"):
        return ()
    out = []
    for p in params.split(","):
        p = p.strip()
        # drop the trailing parameter name: `const rul_slice_t *in` -> `const rul_slice_t *`
        p = re.sub(r"\s*\b[A-Za-z_]\w*$", "", p) if re.search(r"[\s*]\w+$", p) else p
        out.append(re.sub(r"\s*\*\s*", " *", p).strip())
    return tuple(out)


def decls(path: str) -> dict:
    with open(path, encoding="utf-8") as fh:
        text = strip_comments(fh.read())
    found = {}
    for name, params in DECL.findall(text):
        found[name] = normalize_params(params)
    return found


def main(argv: list) -> int:
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    committed = decls(argv[1])
    bad = 0
    for gen in argv[2:]:
        for name, sig in decls(gen).items():
            if name not in committed:
                print(f"ABI header: `{name}` is exported by {gen} but not declared in {argv[1]}")
                bad += 1
            elif committed[name] != sig:
                print(f"ABI header: `{name}` signature differs: header {committed[name]} vs generated {sig}")
                bad += 1
    if bad:
        return 1
    print("ABI header matches the compiled libraries", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
