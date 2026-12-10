#!/usr/bin/env python3
"""Checks rul-core/abi/rustsale_core.h against the headers `rul build --header` generated, in
BOTH directions (Alice M2, PR #137):

  - every export of a library must be declared in that library's section of the committed header,
    with the same signature (parameter names ignored);
  - every declaration in a library's section must be exported by that library;
  - a declaration in the RESERVED section must not be exported by any library (move it first);
  - the shipped core must not export any `rustsale_probe_*` symbol (Alice M3, PR #137).

Sections of the committed header (a declaration outside every known guard belongs to `core`):
  core       always declared                         <- librustsale_core
  probe      #ifdef RUSTSALE_ABI_TEST_PROBES        <- librustsale_probe (test-only)
  ai-plugin  #ifdef RUSTSALE_ABI_AI_RULE_PLUGIN     <- an ai_rules.rls plugin image
  db         #ifdef RUSTSALE_ABI_DB_LIB             <- librustsale_db (#133 A1, `cap FFI`, SQLite)
  reserved   #ifdef RUSTSALE_ABI_PHASE1_RESERVED    <- nobody (yet)

usage: check-abi-header.py <rustsale_core.h> core=<generated.h> probe=<generated.h> ai-plugin=<generated.h> db=<generated.h>
       check-abi-header.py --self-test
"""
import os
import re
import sys
import tempfile

DECL = re.compile(r"rul_abi_result_t\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*;")
SECTION_GUARDS = {
    "RUSTSALE_ABI_TEST_PROBES": "probe",
    "RUSTSALE_ABI_AI_RULE_PLUGIN": "ai-plugin",
    "RUSTSALE_ABI_DB_LIB": "db",
    "RUSTSALE_ABI_PHASE1_RESERVED": "reserved",
}
LIB_SECTIONS = ("core", "probe", "ai-plugin", "db")
# Guards that never hold declarations of their own (include guard, C++ wrapper, shared types).
NEUTRAL_GUARDS = re.compile(r"^(__cplusplus|RUL_ABI_TYPES_DEFINED|RUSTSALE_CORE_H|RUL_EXPORTS_\w+_H)$")
PROBE_PREFIX = "rustsale_probe_"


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


def sectioned_decls(path: str) -> tuple:
    """Returns ({name: (section, sig)}, [errors]) for a committed header."""
    with open(path, encoding="utf-8") as fh:
        text = strip_comments(fh.read())
    found, errors, stack = {}, [], []
    line_starts, line_sections = [], []
    pos = 0
    for line in text.splitlines(keepends=True):
        directive = re.match(r"#\s*(ifdef|ifndef|if|elif|else|endif)\b\s*(.*)", line.strip())
        if directive:
            kind, arg = directive.group(1), directive.group(2).strip()
            if kind in ("ifdef", "ifndef", "if"):
                macro = arg.split()[0] if arg else ""
                if kind == "ifdef" and macro in SECTION_GUARDS:
                    stack.append(SECTION_GUARDS[macro])
                elif NEUTRAL_GUARDS.match(macro):
                    stack.append(None)
                else:
                    stack.append("unknown:" + arg)
            elif kind in ("elif", "else"):
                if stack and stack[-1] is not None:
                    errors.append(f"{path}: `#{kind}` inside the `{stack[-1]}` section is not supported")
            elif not stack:
                errors.append(f"{path}: unbalanced #endif")
            else:
                stack.pop()
        line_starts.append(pos)
        line_sections.append([s for s in stack if s is not None])
        pos += len(line)
    if stack:
        errors.append(f"{path}: unterminated #if block")
    for m in DECL.finditer(text):
        # A declaration belongs to the section open on the line where it starts.
        line_no = sum(1 for off in line_starts if off <= m.start()) - 1
        sections = line_sections[line_no]
        name = m.group(1)
        if len(sections) > 1:
            errors.append(f"{path}: `{name}` is nested in several sections {sections}")
            continue
        section = sections[0] if sections else "core"
        if section.startswith("unknown:"):
            errors.append(f"{path}: `{name}` is declared under an unknown guard `#if {section[8:]}`")
            continue
        if name in found:
            errors.append(f"{path}: `{name}` is declared twice")
            continue
        found[name] = (section, normalize_params(m.group(2)))
    return found, errors


def generated_decls(path: str) -> dict:
    with open(path, encoding="utf-8") as fh:
        text = strip_comments(fh.read())
    return {name: normalize_params(params) for name, params in DECL.findall(text)}


def check(header: str, libs: dict) -> list:
    """Returns the list of problems (empty = header and libraries agree both ways)."""
    committed, problems = sectioned_decls(header)
    missing = [s for s in LIB_SECTIONS if s not in libs]
    if missing:
        problems.append(f"no generated header given for {missing}: cannot check those sections")
        return problems
    exported = {lib: generated_decls(path) for lib, path in libs.items()}

    # Direction 1: library -> header.
    for lib, decls in exported.items():
        for name, sig in decls.items():
            if lib == "core" and name.startswith(PROBE_PREFIX):
                problems.append(f"`{name}` is a trap probe exported by the shipped core ({libs[lib]}); "
                                "probes belong to librustsale_probe only")
                continue
            if name not in committed:
                problems.append(f"`{name}` is exported by {lib} ({libs[lib]}) but not declared in {header}")
                continue
            section, want = committed[name]
            if section != lib:
                problems.append(f"`{name}` is exported by {lib} but {header} declares it in the `{section}` section")
            elif want != sig:
                problems.append(f"`{name}` signature differs: header {want} vs {lib} {sig}")

    # Direction 2: header -> library.
    for name, (section, _sig) in committed.items():
        if section == "reserved":
            continue
        if section == "core" and name.startswith(PROBE_PREFIX):
            problems.append(f"`{name}` is a trap probe declared in the core section of {header}")
        if name not in exported.get(section, {}):
            problems.append(f"`{name}` is declared in the `{section}` section of {header} "
                            f"but {section} ({libs[section]}) does not export it")
    return problems


def main(argv: list) -> int:
    if len(argv) == 2 and argv[1] == "--self-test":
        return self_test()
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    libs = {}
    for arg in argv[2:]:
        lib, sep, path = arg.partition("=")
        if not sep or lib not in LIB_SECTIONS or lib in libs:
            print(f"bad argument `{arg}`\n{__doc__}", file=sys.stderr)
            return 2
        libs[lib] = path
    problems = check(argv[1], libs)
    for p in problems:
        print(f"ABI header: {p}")
    if problems:
        return 1
    counts = {}
    for section, _ in sectioned_decls(argv[1])[0].values():
        counts[section] = counts.get(section, 0) + 1
    summary = ", ".join(f"{s}={counts.get(s, 0)}" for s in (*LIB_SECTIONS, "reserved"))
    print(f"ABI header matches the compiled libraries in both directions ({summary})", file=sys.stderr)
    return 0


# ---- self-test: each failure the checker exists for, on synthetic headers --------------------

_HEADER = """#ifndef RUSTSALE_CORE_H
#define RUSTSALE_CORE_H
#ifdef __cplusplus
extern "C" {
#endif
rul_abi_result_t rustsale_core_ping(int64_t token);
%(core_extra)s
#ifdef RUSTSALE_ABI_TEST_PROBES
rul_abi_result_t rustsale_probe_trap_div(int64_t a, int64_t b);
#endif
#ifdef RUSTSALE_ABI_AI_RULE_PLUGIN
rul_abi_result_t rul_ai_classify_intent(const rul_slice_t *text);
#endif
#ifdef RUSTSALE_ABI_DB_LIB
rul_abi_result_t rustsale_db_exec(const rul_slice_t *req, rul_slice_mut_t *out);
#endif
#ifdef RUSTSALE_ABI_PHASE1_RESERVED
rul_abi_result_t rustsale_conv_filter(const rul_slice_t *req, rul_slice_mut_t *out);
#endif
#ifdef __cplusplus
}
#endif
#endif
"""


def self_test() -> int:
    ok = True
    with tempfile.TemporaryDirectory() as d:
        def write(name, body):
            p = os.path.join(d, name)
            with open(p, "w", encoding="utf-8") as fh:
                fh.write(body)
            return p

        good_core = "rul_abi_result_t rustsale_core_ping(int64_t arg0);\n"
        good_probe = "rul_abi_result_t rustsale_probe_trap_div(int64_t arg0, int64_t arg1);\n"
        good_ai = "rul_abi_result_t rul_ai_classify_intent(const rul_slice_t *arg0 /* r0 */);\n"
        good_db = ("rul_abi_result_t rustsale_db_exec(const rul_slice_t *arg0 /* r0 */, "
                   "rul_slice_mut_t *arg1 /* r1 */);\n")
        cases = [
            # name, core_extra, core.h, probe.h, ai.h, expected substring (None = passes)
            ("agree", "", good_core, good_probe, good_ai, None),
            ("lib export missing from header", "", good_core + "rul_abi_result_t rustsale_core_new(void);\n",
             good_probe, good_ai, "`rustsale_core_new` is exported by core"),
            ("header declaration missing from lib", "rul_abi_result_t rustsale_core_gone(void);",
             good_core, good_probe, good_ai, "`rustsale_core_gone` is declared in the `core` section"),
            ("signature drift", "", "rul_abi_result_t rustsale_core_ping(double arg0);\n",
             good_probe, good_ai, "signature differs"),
            ("core exports a probe", "", good_core + good_probe, good_probe, good_ai,
             "trap probe exported by the shipped core"),
            ("probe declared in core section", "rul_abi_result_t rustsale_probe_trap_x(int64_t n);",
             good_core, good_probe, good_ai, "trap probe declared in the core section"),
            ("probe lib lost a probe", "", good_core, "", good_ai,
             "`rustsale_probe_trap_div` is declared in the `probe` section"),
            ("plugin export not in plugin section", "", good_core, good_probe,
             good_ai + "rul_abi_result_t rul_ai_other(int64_t arg0);\n", "`rul_ai_other` is exported by ai-plugin"),
            ("reserved export shipped", "", good_core + "rul_abi_result_t rustsale_conv_filter(void);\n",
             good_probe, good_ai, "declares it in the `reserved` section"),
            ("db export not in db section", "", good_core, good_probe,
             good_ai, "`rustsale_db_other` is exported by db", good_db + "rul_abi_result_t rustsale_db_other(void);\n"),
            ("db lib lost an export", "", good_core, good_probe, good_ai,
             "`rustsale_db_exec` is declared in the `db` section", ""),
            ("db export leaked into core", "", good_core + good_db, good_probe, good_ai,
             "`rustsale_db_exec` is exported by core"),
        ]
        for case in cases:
            name, extra, core, probe, ai, expect = case[:6]
            db = case[6] if len(case) > 6 else good_db
            header = write("h.h", _HEADER % {"core_extra": extra})
            libs = {"core": write("c.h", core), "probe": write("p.h", probe), "ai-plugin": write("a.h", ai),
                    "db": write("d.h", db)}
            problems = check(header, libs)
            passed = (not problems) if expect is None else any(expect in p for p in problems)
            print(f"self-test {'ok  ' if passed else 'FAIL'} {name}: {problems or 'no problems'}")
            ok &= passed
        header = write("h.h", _HEADER % {"core_extra": ""})
        problems = check(header, {"core": write("c.h", good_core)})
        missing_ok = any("no generated header given" in p for p in problems)
        print(f"self-test {'ok  ' if missing_ok else 'FAIL'} missing library header: {problems}")
        ok &= missing_ok
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
