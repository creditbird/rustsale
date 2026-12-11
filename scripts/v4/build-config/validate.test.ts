// Port of every test in `native/build_env.rs` (Alice R3), plus the case-by-case vectors of #112 N1 and #119 N1-N2.
import { describe, expect, test } from "bun:test";
import {
  checkAnonKey,
  embeddableAnonKey,
  isReal,
  parseDotenv,
  problems,
  resolve,
} from "./validate.ts";
import { ANON_JWT, FAKE_PUBLISHABLE, FAKE_SECRET, GOOD_URL, SERVICE_JWT, check, enc, fakeJwt } from "./support.ts";

const issue = (key: string): string => {
  const r = checkAnonKey(key);
  return r.ok ? "ok" : r.issue;
};

describe("problems()", () => {
  test("problems name each bad setting without its value", () => {
    expect(problems(GOOD_URL, ANON_JWT)).toEqual([]);
    expect(problems(undefined, undefined).length).toBe(2);
    const p = problems("http://secret-ref.supabase.co", "a\nb");
    expect(p.length).toBe(2);
    check(p.every((m) => !m.includes("secret-ref")), "url value not in message");
    expect(problems("https://x\n", ANON_JWT).length).toBe(1);
  });

  test("the messages are the Rust messages, word for word", () => {
    expect(problems(undefined, undefined)).toEqual([
      "VITE_SUPABASE_URL is missing, empty or still the .env.example placeholder",
      "VITE_SUPABASE_ANON_KEY is missing, empty or still the .env.example placeholder",
    ]);
    expect(problems("http://p.supabase.co", FAKE_SECRET)).toEqual([
      "VITE_SUPABASE_URL is not an https:// URL",
      "VITE_SUPABASE_ANON_KEY is not a public key (a secret key, or a JWT whose role claim is not anon)",
    ]);
    expect(problems("https://x\n", "k\n")).toEqual([
      "VITE_SUPABASE_URL contains a line break",
      "VITE_SUPABASE_ANON_KEY contains a line break",
    ]);
    expect(problems(GOOD_URL, "plain-text")).toEqual([
      "VITE_SUPABASE_ANON_KEY is neither an sb_publishable_ key nor a JWT with a readable role claim",
    ]);
  });
});

describe("checkAnonKey()", () => {
  test("an anon JWT is accepted (whitespace and payload padding do not matter)", () => {
    expect(issue(fakeJwt('{"role":"anon"}'))).toBe("ok");
    const key = fakeJwt('{"role":"anon","exp":1}');
    const [h, p, s] = key.split(".") as [string, string, string];
    expect(issue(`  ${key}\n`)).toBe("ok");
    expect(issue(`${h}.${p}==.${s}`)).toBe("ok");
  });

  test("a publishable key is accepted and a secret key is refused", () => {
    expect(issue(FAKE_PUBLISHABLE)).toBe("ok");
    expect(issue(`  ${FAKE_PUBLISHABLE}\n`)).toBe("ok");
    expect(issue(FAKE_SECRET)).toBe("WrongRole");
    expect(problems(GOOD_URL, FAKE_PUBLISHABLE)).toEqual([]);
    const p = problems(GOOD_URL, FAKE_SECRET);
    expect(p.length).toBe(1);
    check(p.every((m) => !m.includes("fake_guard_test")), "secret not in message");
    // a lookalike that only contains the prefix later on is not a publishable key
    expect(issue("x" + FAKE_PUBLISHABLE)).toBe("NotAJwt");
  });

  test("quoted and commented secret keys are refused (#112 N1, #119 N1-N2)", () => {
    const envCases = [
      `"${FAKE_SECRET}"`,
      `'${FAKE_SECRET}'`,
      `"${FAKE_SECRET}" # new key`,
      `'${FAKE_SECRET}' # new key`,
      `  ${FAKE_SECRET} # inline comment`,
      `${FAKE_PUBLISHABLE} # ${FAKE_SECRET}`,
      `prefix_${FAKE_SECRET}`,
    ];
    envCases.forEach((raw, i) => {
      check(issue(raw) === "WrongRole", `env case ${i} is WrongRole`);
      check(embeddableAnonKey(raw) === undefined, `env case ${i} is not embeddable`);
      const p = problems(GOOD_URL, raw);
      check(p.length === 1, `env case ${i} gives one problem`);
      check(p.every((m) => !m.includes("fake_guard_test_0001")), `env case ${i} message has no key`);
    });

    const dotenvCases = [
      `VITE_SUPABASE_ANON_KEY="${FAKE_SECRET}" # new key\n`,
      `VITE_SUPABASE_ANON_KEY='${FAKE_SECRET}' # new key\n`,
      `VITE_SUPABASE_ANON_KEY=${FAKE_SECRET} # new key\n`,
      `export VITE_SUPABASE_ANON_KEY="${FAKE_SECRET}" # new key\n`,
      `VITE_SUPABASE_ANON_KEY="  ${FAKE_SECRET}  " # padded\n`,
    ];
    dotenvCases.forEach((file, i) => {
      const resolved = resolve(undefined, file, "VITE_SUPABASE_ANON_KEY");
      check(resolved !== undefined && issue(resolved) === "WrongRole", `dotenv case ${i} is WrongRole`);
      check(embeddableAnonKey(resolved) === undefined, `dotenv case ${i} is not embeddable`);
    });

    const serviceCases = [
      `"${SERVICE_JWT}" # prod.v2`,
      `'${SERVICE_JWT}' # prod.v2`,
      `${SERVICE_JWT} # prod.v2`,
      `"${SERVICE_JWT}`,
    ];
    serviceCases.forEach((raw, i) => {
      check(issue(raw) === "WrongRole", `service case ${i} is WrongRole`);
      check(embeddableAnonKey(raw) === undefined, `service case ${i} is not embeddable`);
      const p = problems(GOOD_URL, raw);
      check(p.length === 1, `service case ${i} gives one problem`);
      check(p.every((m) => !m.includes("service_role")), `service case ${i} message has no role`);
      check(
        p.every((m) => SERVICE_JWT.split(".").every((part) => !m.includes(part))),
        `service case ${i} message has no key part`,
      );
    });
  });

  test("an env var holding two tokens is refused, never embedded (#119 N2)", () => {
    for (const [i, raw] of [
      `${ANON_JWT} ${ANON_JWT}`,
      `${FAKE_PUBLISHABLE} ${FAKE_PUBLISHABLE}`,
      `${ANON_JWT}\t${FAKE_PUBLISHABLE}`,
      `${ANON_JWT} ${SERVICE_JWT}`,
    ].entries()) {
      check(!checkAnonKey(raw).ok, `two-token case ${i} refused`);
      check(embeddableAnonKey(raw) === undefined, `two-token case ${i} not embeddable`);
    }
    expect(issue(`${ANON_JWT} ${SERVICE_JWT}`)).not.toBe("ok");
  });

  test("a service_role JWT is refused as the wrong role", () => {
    expect(issue(SERVICE_JWT)).toBe("WrongRole");
    const p = problems(GOOD_URL, SERVICE_JWT);
    expect(p.length).toBe(1);
    check(p.every((m) => !m.includes("service_role")), "role not in message");
    check(p.every((m) => SERVICE_JWT.split(".").every((part) => !m.includes(part))), "key part not in message");
    for (const other of ['{"role":"authenticated"}', '{"role":""}']) {
      expect(issue(fakeJwt(other))).toBe("WrongRole");
    }
  });

  test("a broken JWT is refused without echoing it", () => {
    const bad = [
      "aaa.%%%not-base64%%%.sig",
      `aaa.${enc("not json")}.sig`,
      `aaa.${enc('{"sub":"no role"}')}.sig`,
      `aaa.${enc('{"role":7}')}.sig`,
      "aaa..sig",
    ];
    bad.forEach((raw, i) => check(issue(raw) === "NotAJwt", `broken case ${i} is NotAJwt`));
    const p = problems(GOOD_URL, "aaa.%%%not-base64%%%.sig");
    expect(p.length).toBe(1);
    check(p.every((m) => !m.includes("not-base64")), "garbage not in message");
  });

  test("a string that is not a JWT is refused", () => {
    for (const bad of ["k", "plain-secret-text", "one.two", "a.b.c.d", "sb_other_fake"]) {
      check(issue(bad) === "NotAJwt", `non-jwt ${bad.length}-char string is NotAJwt`);
    }
    const p = problems(GOOD_URL, "plain-secret-text");
    expect(p.length).toBe(1);
    check(p.every((m) => !m.includes("plain-secret-text")), "text not in message");
  });

  test("payloads Rust's strict base64 refuses are refused here too", () => {
    // standard-alphabet characters, length%4==1, and non-canonical trailing bits
    for (const payload of ["ab+/", "abcde", "eyJyb2xlIjoiYW5vbiJ9x"]) {
      check(issue(`aaa.${payload}.sig`) === "NotAJwt", `strict base64 case ${payload.length}`);
    }
    // payload that is valid UTF-8-free binary
    expect(issue(`aaa.${Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url")}.sig`)).toBe("NotAJwt");
    // JSON that is not an object
    expect(issue(`aaa.${enc("[1,2]")}.sig`)).toBe("NotAJwt");
    expect(issue(`aaa.${enc("null")}.sig`)).toBe("NotAJwt");
  });
});

describe("embeddableAnonKey()", () => {
  test("only validated keys are embeddable", () => {
    expect(embeddableAnonKey(undefined)).toBeUndefined();
    check(embeddableAnonKey(ANON_JWT) === ANON_JWT, "anon jwt embeds unchanged");
    check(embeddableAnonKey(FAKE_PUBLISHABLE) === FAKE_PUBLISHABLE, "publishable embeds unchanged");
    check(embeddableAnonKey(`  ${FAKE_PUBLISHABLE}  `) === FAKE_PUBLISHABLE, "padding trimmed");
    const rejected = [
      `${FAKE_PUBLISHABLE}\n`,
      FAKE_SECRET,
      `"${FAKE_SECRET}" # comment`,
      SERVICE_JWT,
      "plain-unclassifiable-garbage",
      `"${FAKE_PUBLISHABLE}"`,
      `${FAKE_PUBLISHABLE} # comment`,
      `"${ANON_JWT}" # comment`,
    ];
    rejected.forEach((raw, i) => check(embeddableAnonKey(raw) === undefined, `rejected case ${i}`));

    // Quoted + commented public keys in `.env` are stripped by parseDotenv and embed cleanly.
    const dotenv = `VITE_SUPABASE_ANON_KEY="${FAKE_PUBLISHABLE}" # prod\n`;
    const resolved = resolve(undefined, dotenv, "VITE_SUPABASE_ANON_KEY");
    check(embeddableAnonKey(resolved) === FAKE_PUBLISHABLE, "quoted+commented dotenv key embeds clean");
  });
});

describe("parseDotenv() / resolve()", () => {
  test("dotenv values are read with quotes and comments", () => {
    const text = [
      "# c",
      "VITE_A=one",
      'export VITE_B="two words"',
      "VITE_C='three'",
      "  VITE_D = four ",
      'VITE_F="quoted" # inline comment',
      "VITE_G='single' # inline comment",
      "VITE_H=unquoted # inline comment",
      'VITE_I="a # b" # trailing comment',
      "VITE_J=# only comment",
      "",
    ].join("\n");
    expect(parseDotenv(text, "VITE_A")).toBe("one");
    expect(parseDotenv(text, "VITE_B")).toBe("two words");
    expect(parseDotenv(text, "VITE_C")).toBe("three");
    expect(parseDotenv(text, "VITE_D")).toBe("four");
    expect(parseDotenv(text, "VITE_E")).toBeUndefined();
    expect(parseDotenv(text, "VITE_F")).toBe("quoted");
    expect(parseDotenv(text, "VITE_G")).toBe("single");
    expect(parseDotenv(text, "VITE_H")).toBe("unquoted");
    expect(parseDotenv(text, "VITE_I")).toBe("a # b");
    expect(parseDotenv(text, "VITE_J")).toBe("");
    expect(resolve(undefined, text, "VITE_J")).toBeUndefined();
  });

  test("a quoted value with an inline comment and the export prefix (R3 named cases)", () => {
    const text = 'export VITE_SUPABASE_URL="https://p.supabase.co" # prod\r\nVITE_SUPABASE_ANON_KEY=\'k\'\r\n';
    expect(parseDotenv(text, "VITE_SUPABASE_URL")).toBe("https://p.supabase.co");
    expect(parseDotenv(text, "VITE_SUPABASE_ANON_KEY")).toBe("k");
    // `export` needs the space; a name that merely starts with it is another variable
    expect(parseDotenv("exportVITE_X=1\n", "VITE_X")).toBeUndefined();
    // a commented-out line never matches; the first real line wins
    expect(parseDotenv("# VITE_X=old\nVITE_X=new\nVITE_X=later\n", "VITE_X")).toBe("new");
  });

  test("the example placeholders never count as settings", () => {
    const example =
      "VITE_SUPABASE_URL=https://your-project-ref.supabase.co\nVITE_SUPABASE_ANON_KEY=your_supabase_anon_key_here\n";
    expect(resolve(undefined, example, "VITE_SUPABASE_URL")).toBeUndefined();
    expect(resolve(undefined, example, "VITE_SUPABASE_ANON_KEY")).toBeUndefined();
    expect(resolve("", undefined, "VITE_SUPABASE_URL")).toBeUndefined();
    expect(isReal("https://xyzcompany.supabase.co")).toBe(false);
  });

  test("the environment wins over the file", () => {
    const file = "VITE_SUPABASE_URL=https://file.supabase.co\n";
    expect(resolve("https://env.supabase.co", file, "VITE_SUPABASE_URL")).toBe("https://env.supabase.co");
    expect(resolve(undefined, file, "VITE_SUPABASE_URL")).toBe("https://file.supabase.co");
  });
});
