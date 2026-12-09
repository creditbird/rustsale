# `rul-core` — Verified Rul v1.2 GA Application Core for RustSale v4

- `abi/`: Canonical C-ABI header (`rustsale_core.h`) & Section 5d `RLFX` export contract.
- `src/`: Rul `.rls` domain modules linked with `/home/arch/Project/rul/stdlib/*.rls`.
- Build target: `librustsale_core.{so,dylib,dll}` compiled via `rul link --shared` + `rul build --shared`.
- `scripts/v4/build-rul-core.sh` builds the library outside the repo; contract, bridge and tests: [`docs/v4/rul-core-abi.md`](../docs/v4/rul-core-abi.md).
- `src/rustsale_core.rls` (CAP_NONE core, #132 smoke surface) and `src/rustsale_probe.rls` (test-only, `cap DIVERGE`, never shipped).
