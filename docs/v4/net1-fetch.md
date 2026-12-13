# NET-1: Facebook account/pages and country loader (#186) - moved to the engine

This page described the TSX `fetch` implementation (`netGuard.ts`, `facebookNet.ts`, `countryDownload.ts`,
`netDefaults.ts`). Those files, their tests and the Facebook/GeoNames grants in `app/nsh.json` are deleted by the
#232 cut-over (decision Q3: no `fetch` fallback in TSX).

Where things are now:

- Design and decisions: `docs/v4/net1-move-to-engine.md` (Q1-Q4, section 7 for the app-side notes).
- Engine ops (`crates/rustsale-engine/src/net1/mod.rs`): `facebook.discoverPages`, `facebook.saveAccount`,
  `catalog.loadCountry` (event `catalog-progress`). The network guard cases (https + allowlist, no redirects,
  bounded body, redaction) are engine tests there.
- TSX side: `app/stores/netEngine.ts` over `app/stores/engineOps.ts`.
- Tests: `app/NetEngine.test.ts` (pure TSX, runs in `app TSX tests (no Rust)`).

The old findings N1-N3 (host allowlist, body bound, timeout covering the body) are the engine's job now; see the
net1 module tests.
