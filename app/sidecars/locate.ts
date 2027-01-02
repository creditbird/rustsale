/**
 * RS #743 (Wave 2) & RS #744 (Wave 3): cross-platform shared-library locator for in-process `nsh-rul`
 * (`RLFX` v1) sidecars and one-shot runners:
 *   - `media`:     `librsale_media.{so,dylib,dll}`
 *   - `util`:      `librsale_util.{so,dylib,dll}`
 *   - `license`:   `librsale_license.{so,dylib,dll}`
 *   - `campaigns`: `librsale_campaigns.{so,dylib,dll}`
 *   - `fb_poller`: `librsale_fb_poller.{so,dylib,dll}`
 *
 * Follows `app/worker/locate.ts` (`RS #742`):
 *   - Never loads by bare name or relative path (no implicit PATH / LD_LIBRARY_PATH lookup).
 *   - Rejects empty strings, relative paths, UNC paths, ASCII control characters, and
 *     non-Linux platforms without an explicit path or env override.
 *   - Never reads `process.env` directly in non-test TSX (`check-env-reads.ts`).
 */
import { WorkerError } from "../worker/errors";
import { isAbsolutePath, pickEnvBinary } from "../worker/locate";

/** All 5 in-process `nsh-rul` (`RLFX` v1) shared-library kinds (3 sidecar slots + 2 one-shot runners). */
export type InProcessSidecarKind = "media" | "util" | "license" | "campaigns" | "fb_poller";

export const IN_PROCESS_SIDECAR_KINDS: readonly InProcessSidecarKind[] = [
  "media",
  "util",
  "license",
  "campaigns",
  "fb_poller",
];

/** The 3 `rulSidecars.ts` slot kinds migrated to in-process `nsh-rul` (`scraper` remains child process). */
export type InProcessRulSidecarKind = "media" | "util" | "license";

export const IN_PROCESS_RUL_SIDECAR_KINDS: readonly InProcessRulSidecarKind[] = [
  "media",
  "util",
  "license",
];

export const MEDIA_LIB_BASE = "librsale_media";
export const MEDIA_LIB_PROGRAM = "/opt/rsale/librsale_media.so";
export const MEDIA_LIB_ENV = "RSALE_MEDIA_LIB";
const LEGACY_MEDIA_LIB_ENV = "RUSTSALE_MEDIA_LIB";

export const UTIL_LIB_BASE = "librsale_util";
export const UTIL_LIB_PROGRAM = "/opt/rsale/librsale_util.so";
export const UTIL_LIB_ENV = "RSALE_UTIL_LIB";
const LEGACY_UTIL_LIB_ENV = "RUSTSALE_UTIL_LIB";

export const LICENSE_LIB_BASE = "librsale_license";
export const LICENSE_LIB_PROGRAM = "/opt/rsale/librsale_license.so";
export const LICENSE_LIB_ENV = "RSALE_LICENSE_LIB";
const LEGACY_LICENSE_LIB_ENV = "RUSTSALE_LICENSE_LIB";

export const CAMPAIGNS_LIB_BASE = "librsale_campaigns";
export const CAMPAIGNS_LIB_PROGRAM = "/opt/rsale/librsale_campaigns.so";
export const CAMPAIGNS_LIB_ENV = "RSALE_CAMPAIGNS_LIB";
const LEGACY_CAMPAIGNS_LIB_ENV = "RUSTSALE_CAMPAIGNS_LIB";

export const FB_POLLER_LIB_BASE = "librsale_fb_poller";
export const FB_POLLER_LIB_PROGRAM = "/opt/rsale/librsale_fb_poller.so";
export const FB_POLLER_LIB_ENV = "RSALE_FB_POLLER_LIB";
const LEGACY_FB_POLLER_LIB_ENV = "RUSTSALE_FB_POLLER_LIB";

interface SidecarLibSpec {
  readonly kind: InProcessSidecarKind;
  readonly baseName: string;
  readonly defaultProgram: string;
  readonly envVar: string;
  readonly legacyEnvVar: string;
  readonly label: string;
}

const SIDECAR_LIB_SPECS: Readonly<Record<InProcessSidecarKind, SidecarLibSpec>> = {
  media: {
    kind: "media",
    baseName: MEDIA_LIB_BASE,
    defaultProgram: MEDIA_LIB_PROGRAM,
    envVar: MEDIA_LIB_ENV,
    legacyEnvVar: LEGACY_MEDIA_LIB_ENV,
    label: "media",
  },
  util: {
    kind: "util",
    baseName: UTIL_LIB_BASE,
    defaultProgram: UTIL_LIB_PROGRAM,
    envVar: UTIL_LIB_ENV,
    legacyEnvVar: LEGACY_UTIL_LIB_ENV,
    label: "util",
  },
  license: {
    kind: "license",
    baseName: LICENSE_LIB_BASE,
    defaultProgram: LICENSE_LIB_PROGRAM,
    envVar: LICENSE_LIB_ENV,
    legacyEnvVar: LEGACY_LICENSE_LIB_ENV,
    label: "license",
  },
  campaigns: {
    kind: "campaigns",
    baseName: CAMPAIGNS_LIB_BASE,
    defaultProgram: CAMPAIGNS_LIB_PROGRAM,
    envVar: CAMPAIGNS_LIB_ENV,
    legacyEnvVar: LEGACY_CAMPAIGNS_LIB_ENV,
    label: "campaigns",
  },
  fb_poller: {
    kind: "fb_poller",
    baseName: FB_POLLER_LIB_BASE,
    defaultProgram: FB_POLLER_LIB_PROGRAM,
    envVar: FB_POLLER_LIB_ENV,
    legacyEnvVar: LEGACY_FB_POLLER_LIB_ENV,
    label: "fb_poller",
  },
};

export function isInProcessSidecarKind(kind: string): kind is InProcessSidecarKind {
  return (
    kind === "media" ||
    kind === "util" ||
    kind === "license" ||
    kind === "campaigns" ||
    kind === "fb_poller"
  );
}

export function isInProcessRulSidecarKind(kind: string): kind is InProcessRulSidecarKind {
  return kind === "media" || kind === "util" || kind === "license";
}

/** Platform shared library filename (`.so` Linux, `.dylib` macOS/darwin, `.dll` Windows/win32). */
export function sidecarLibFileName(kind: InProcessSidecarKind, platform: string): string {
  const base = SIDECAR_LIB_SPECS[kind].baseName;
  if (platform === "macos" || platform === "darwin") return `${base}.dylib`;
  if (platform === "windows" || platform === "win32") return `${base}.dll`;
  return `${base}.so`;
}

/**
 * Normalizes an absolute shared-library override when the final path segment is the bare stem
 * (`librsale_media` or `librsale_util`) without its platform extension (`.so` / `.dylib` / `.dll`).
 */
export function normalizeSidecarLibPath(
  kind: InProcessSidecarKind,
  libPath: string,
  platform: string,
): string {
  const baseName = SIDECAR_LIB_SPECS[kind].baseName;
  const slash = Math.max(libPath.lastIndexOf("/"), libPath.lastIndexOf("\\"));
  const segment = slash >= 0 ? libPath.slice(slash + 1) : libPath;
  if (segment.toLowerCase() === baseName) {
    const ext = sidecarLibFileName(kind, platform).slice(baseName.length);
    return `${libPath}${ext}`;
  }
  return libPath;
}

/**
 * Builds an absolute shared-library path under `installDir` for any desktop platform
 * (Linux `/opt/rsale/librsale_{media,util}.so`, macOS `/Applications/RSale.app/Contents/MacOS/librsale_{media,util}.dylib`,
 * Windows `C:\Program Files\RSale\librsale_{media,util}.dll`).
 */
export function packagedSidecarLibPath(
  installDir: string,
  kind: InProcessSidecarKind,
  platform: string,
): string {
  if (!isAbsolutePath(installDir)) {
    throw new WorkerError(
      "SPAWN_FAILED",
      `the install directory "${installDir}" is not an absolute path`,
      false,
    );
  }
  const cleanDir = installDir.replace(/[/\\]+$/u, "");
  const sep = (platform === "windows" || platform === "win32") && /^[A-Za-z]:\\/u.test(installDir) ? "\\" : "/";
  return `${cleanDir}${sep}${sidecarLibFileName(kind, platform)}`;
}

/**
 * Resolves the absolute shared-library path for an in-process `nsh-rul` sidecar (`RS #743`):
 * explicit `libPath` -> `env.RSALE_{MEDIA,UTIL}_LIB` -> silent fallback `env.RUSTSALE_{MEDIA,UTIL}_LIB`
 * -> Linux default `/opt/rsale/librsale_{media,util}.so`.
 * Rejects bare names, relative paths, UNC paths, control characters, and non-Linux platforms without an explicit path.
 */
export function resolveSidecarLibPath(
  kind: InProcessSidecarKind,
  libPath: string | undefined,
  platform: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  const spec = SIDECAR_LIB_SPECS[kind];
  const chosen = libPath ?? pickEnvBinary(env, spec.envVar, spec.legacyEnvVar);
  if (chosen !== undefined) {
    if (!isAbsolutePath(chosen)) {
      throw new WorkerError(
        "SPAWN_FAILED",
        `the ${spec.label} library path "${chosen}" is not an absolute path; bare and relative library paths are refused`,
        false,
      );
    }
    return normalizeSidecarLibPath(kind, chosen, platform);
  }
  if (platform !== "linux") {
    throw new WorkerError(
      "SPAWN_FAILED",
      `no packaged ${sidecarLibFileName(kind, platform)} for ${platform}: pass the absolute path of one`,
      false,
    );
  }
  return spec.defaultProgram;
}

/** Diagnostic message when loading an in-process sidecar shared library fails. */
export function sidecarLibLoadFailureMessage(
  kind: InProcessSidecarKind,
  libPath: string,
  err: unknown,
): string {
  const text = err instanceof Error ? err.message : String(err);
  return `could not load ${SIDECAR_LIB_SPECS[kind].label} library ${libPath}: ${text}`;
}
