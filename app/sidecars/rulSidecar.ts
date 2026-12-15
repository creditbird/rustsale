/**
 * RS-V4 #380 (M4): generic pure-TSX locator, supervisor, and NDJSON client for the 4 new pure-Rul sidecars:
 *   - `license` -> `/opt/rustsale-v4/rustsale-license-worker`
 *   - `util`    -> `/opt/rustsale-v4/rustsale-util-worker`
 *   - `scraper` -> `/opt/rustsale-v4/rustsale-scraper-worker`
 *   - `media`   -> `/opt/rustsale-v4/rustsale-media-worker`
 *
 * Mirrors `app/zalo/{locate,supervisor,client}.ts`:
 *   - packaged absolute paths only (never looked up in PATH);
 *   - optional `env` map lookup (`RUSTSALE_{LICENSE,UTIL,SCRAPER,MEDIA}_WORKER_BIN`) for test/harness overrides
 *     without reading `process.env` in non-test TSX (`check-env-reads.ts`);
 *   - every unsolicited `{"event":...}` line is forwarded straight into `emitCoreEvent` just like `EngineClient`.
 */
import { isAbsolutePath } from "../worker/locate";
import {
  ZaloWorkerClient,
  type ZaloWorkerCallOptions,
  type ZaloWorkerClientOptions,
} from "../zalo/client";
import type { ZaloWorkerEvent, ZaloWorkerState } from "../zalo/supervisor";

export type RulSidecarKind = "license" | "util" | "scraper" | "media";

export const RUL_SIDECAR_KINDS: readonly RulSidecarKind[] = ["license", "util", "scraper", "media"];

export interface RulSidecarSpec {
  readonly kind: RulSidecarKind;
  readonly fileName: string;
  readonly program: string;
  readonly envVar: string;
  readonly label: string;
}

/**
 * Exact packaged Linux paths listed in `app/nsh.json` `capabilities.process.execute`.
 * Keeping `program: "/opt/rustsale-v4/..."` literals lets `check-capabilities.ts` verify every grant statically.
 */
export const RUL_SIDECAR_SPECS: Readonly<Record<RulSidecarKind, RulSidecarSpec>> = {
  license: {
    kind: "license",
    fileName: "rustsale-license-worker",
    program: "/opt/rustsale-v4/rustsale-license-worker",
    envVar: "RUSTSALE_LICENSE_WORKER_BIN",
    label: "license worker",
  },
  util: {
    kind: "util",
    fileName: "rustsale-util-worker",
    program: "/opt/rustsale-v4/rustsale-util-worker",
    envVar: "RUSTSALE_UTIL_WORKER_BIN",
    label: "util worker",
  },
  scraper: {
    kind: "scraper",
    fileName: "rustsale-scraper-worker",
    program: "/opt/rustsale-v4/rustsale-scraper-worker",
    envVar: "RUSTSALE_SCRAPER_WORKER_BIN",
    label: "scraper worker",
  },
  media: {
    kind: "media",
    fileName: "rustsale-media-worker",
    program: "/opt/rustsale-v4/rustsale-media-worker",
    envVar: "RUSTSALE_MEDIA_WORKER_BIN",
    label: "media worker",
  },
};

export type RulSidecarState = ZaloWorkerState;
export type RulSidecarEvent = ZaloWorkerEvent;
export type RulSidecarCallOptions = ZaloWorkerCallOptions;

export interface RulSidecarClientOptions extends ZaloWorkerClientOptions {
  kind: RulSidecarKind;
  /** Optional env map (tests/harnesses); non-test app code never reads `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

export class RulSidecarError extends Error {
  constructor(
    readonly kind: RulSidecarKind,
    readonly code: "SPAWN_FAILED" | "SIDECAR_DEAD" | "SIDECAR_STOPPED" | "SIDECAR_NOT_RUNNING",
    message: string,
    readonly retry: boolean,
  ) {
    super(message);
    this.name = "RulSidecarError";
  }
}

/**
 * Resolves the absolute binary path for one of the 4 pure-Rul sidecars.
 * Priority: explicit `command` -> `env?.[spec.envVar]` -> packaged `/opt/rustsale-v4/rustsale-<kind>-worker` on Linux.
 */
export function resolveRulSidecarCommand(
  kind: RulSidecarKind,
  command?: string,
  platform = "linux",
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const spec = RUL_SIDECAR_SPECS[kind];
  const envVal = env?.[spec.envVar]?.trim();
  const chosen = command ?? (envVal !== undefined && envVal !== "" ? envVal : undefined);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new RulSidecarError(
        kind,
        "SPAWN_FAILED",
        `the ${spec.label} command "${chosen}" is not an absolute path; the app does not look workers up in PATH`,
        false,
      );
    }
    return chosen;
  }
  if (platform !== "linux") {
    throw new RulSidecarError(
      kind,
      "SPAWN_FAILED",
      `no packaged ${spec.fileName} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return spec.program;
}

/**
 * Persistent NDJSON sidecar client for one of the 4 pure-Rul workers (`license`, `util`, `scraper`, `media`).
 * Reuses `ZaloWorkerClient`'s tested supervisor + NDJSON framing + `emitCoreEvent` push forwarding.
 */
export class RulSidecarClient extends ZaloWorkerClient {
  readonly kind: RulSidecarKind;
  readonly resolvedCommand: string;

  constructor(opts: RulSidecarClientOptions) {
    const platform = opts.platform ?? "linux";
    const resolvedCommand = resolveRulSidecarCommand(opts.kind, opts.command, platform, opts.env);
    super({
      ...opts,
      command: resolvedCommand,
    });
    this.kind = opts.kind;
    this.resolvedCommand = resolvedCommand;
  }
}
