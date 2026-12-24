/**
 * RS #600: the daemon's `agent.*` reason codes as sentences for the person. A code with no translation yet is shown
 * as it is, never dropped. Over the desktop channel a refused call carries only the daemon's English sentence (no
 * string code), so those sentences are recognised too.
 */
import { t, type I18nKey } from "./i18n";

const REASON_KEY: Record<string, I18nKey> = {
  registered: "settings.agents.reason.registered",
  installed: "settings.agents.reason.installed",
  unchanged: "settings.agents.reason.unchanged",
  failed: "settings.agents.reason.failed",
  "refused-symlink": "settings.agents.reason.symlink",
  "refused-invalid-json": "settings.agents.reason.invalidJson",
  "refused-jsonc-comments": "settings.agents.reason.jsonc",
  "refused-unsupported-toml": "settings.agents.reason.toml",
  "refused-too-large": "settings.agents.reason.tooLarge",
  "refused-unreadable": "settings.agents.reason.unreadable",
  "refused-read-only": "settings.agents.reason.readOnly",
  "refused-cannot-create": "settings.agents.reason.cannotCreate",
  TOKEN_LIMIT: "settings.agents.reason.tokenLimit",
  EXISTS: "settings.agents.nameTaken",
  SYMLINK: "settings.agents.reason.tokenSymlink",
  BAD_REGISTRY: "settings.agents.reason.badRegistry",
  IO_ERROR: "settings.agents.reason.io",
  NO_HOME: "settings.agents.reason.noHome",
};

const MESSAGE_CODE: Record<string, string> = {
  "a client with that name already exists": "EXISTS",
  "cli.token or the clients file is a symlink; nothing was changed": "SYMLINK",
  "clients file is not a JSON array of objects; nothing was changed": "BAD_REGISTRY",
  "cannot read or write the data dir": "IO_ERROR",
  "HOME is not set": "NO_HOME",
  "64 active tokens already; revoke one first. Nothing was changed": "TOKEN_LIMIT",
};

export function agentReason(code: string): string {
  const key = REASON_KEY[code];
  return key === undefined ? code : t(key);
}

/** The reason of a thrown `agent.*` call; `fallback` is the generic sentence that leads an unknown one. */
export function agentErrorText(e: unknown, fallback: string): string {
  const err = e as { code?: unknown; message?: unknown } | null;
  const code = typeof err?.code === "string" ? err.code : "";
  const message = typeof err?.message === "string" ? err.message.trim() : "";
  const known = REASON_KEY[code] ?? REASON_KEY[MESSAGE_CODE[message] ?? ""];
  if (known !== undefined) return t(known);
  const raw = message || code;
  return raw === "" ? fallback : `${fallback} (${raw})`;
}
