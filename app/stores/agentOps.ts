/**
 * RS #600: typed client of the desktop daemon's `agent.*` RPC (Settings -> AI Agents).
 *
 * The raw API token exists only in the reply of `agent.tokens.create`. Nothing here stores, caches or logs it:
 * `createAgentToken` hands it straight to the caller (the reveal dialog), and errors carry no payload.
 */
import { callDesktopDaemon, type DesktopDaemonCall } from "./daemon";
import { CoreError } from "./coreError";

export type AgentPreset = "readonly" | "crm" | "full";
export const AGENT_PRESETS: AgentPreset[] = ["readonly", "crm", "full"];
export const DEFAULT_AGENT_PRESET: AgentPreset = "crm";

export type AgentGuideClient =
  | "claude-desktop" | "claude-code" | "cursor" | "codex" | "opencode" | "openmausbot" | "http";

export const AGENT_GUIDES: { id: AgentGuideClient; label: string }[] = [
  { id: "claude-desktop", label: "Claude Desktop" },
  { id: "claude-code", label: "Claude Code" },
  { id: "cursor", label: "Cursor" },
  { id: "codex", label: "Codex" },
  { id: "opencode", label: "OpenCode" },
  { id: "openmausbot", label: "OpenMausBot" },
  { id: "http", label: "HTTP / cURL" },
];

export interface AgentClient {
  id: string;
  label: string;
  detected: boolean;
  registered: boolean;
  skillInstalled: boolean;
}

export interface AgentStatus {
  daemon: { reachable: boolean; port: number };
  endpoints: { mcp: string; skill: string; llms: string };
  token: { present: boolean; client: string; scopes: string[]; disabled: boolean };
  skill: { path: string };
  clients: AgentClient[];
}

export interface AgentSetupArgs {
  preset: AgentPreset;
  clients: string[];
  installSkills: boolean;
  registerMcp: boolean;
}

export interface AgentSetupResult {
  ok: boolean;
  preset: string;
  scopes: string[];
  skills: AgentSkillResult[];
  mcp: AgentMcpResult[];
}

/** One skill folder the daemon tried to write; `action` is its code (`installed`, `failed`, `refused-symlink`, ...). */
export interface AgentSkillResult {
  id: string;
  path: string;
  action: string;
}

/** One app's MCP registration; `paste` is the block to add by hand when the daemon refuses to edit the file. */
export interface AgentMcpResult {
  client: string;
  action: string;
  backup: string;
  config: string;
  paste: string;
}

export interface AgentToken {
  name: string;
  scopes: string[];
  disabled: boolean;
  createdAt: string;
}

export interface AgentNewToken {
  name: string;
  scopes: string[];
  token: string;
}

const TIMEOUT = { timeoutMs: 15_000 };
/** `agent.setup` writes client config files and copies skills, so it gets longer. */
const SETUP_TIMEOUT = { timeoutMs: 60_000 };

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** The only step codes that mean the step is in place; any other code, known or not, is a problem to show. */
export const isAgentStepOk = (action: string): boolean =>
  action === "registered" || action === "installed" || action === "unchanged";

/** A skill or scope entry arrives as a string; an object is named by its `path`, `name` or `id`. */
const names = (v: unknown): string[] =>
  list(v)
    .map((x) => (typeof x === "string" ? x : str(rec(x).path) || str(rec(x).name) || str(rec(x).id)))
    .filter((x) => x !== "");

/** True when the running daemon predates `agent.*` (an older `rsale-daemon` next to a newer app). */
export function isAgentUnsupportedError(e: unknown): boolean {
  const r = rec(e);
  if (r.code === "unsupported_op" || r.code === -104) return true;
  return typeof r.message === "string" && /\b(unsupported op|unknown op|not implemented)\b/iu.test(r.message);
}

export function normalizeAgentStatus(raw: unknown): AgentStatus {
  const r = rec(raw);
  if (r.daemon === undefined) throw new CoreError("internal", "agent.status: invalid reply");
  const daemon = rec(r.daemon);
  const endpoints = rec(r.endpoints);
  const token = rec(r.token);
  return {
    daemon: { reachable: daemon.reachable === true, port: typeof daemon.port === "number" ? daemon.port : 8787 },
    endpoints: { mcp: str(endpoints.mcp), skill: str(endpoints.skill), llms: str(endpoints.llms) },
    token: {
      present: token.present === true,
      client: str(token.client),
      scopes: names(token.scopes),
      disabled: token.disabled === true,
    },
    skill: { path: str(rec(r.skill).path) },
    clients: list(r.clients).map(rec).filter((c) => str(c.id) !== "").map((c) => ({
      id: str(c.id),
      label: str(c.label) || str(c.id),
      detected: c.detected === true,
      registered: c.registered === true,
      skillInstalled: c.skillInstalled === true,
    })),
  };
}

export async function loadAgentStatus(daemonCall: DesktopDaemonCall = callDesktopDaemon): Promise<AgentStatus> {
  return normalizeAgentStatus(await daemonCall("daemon", "agent.status", {}, TIMEOUT));
}

export async function setupAgents(
  args: AgentSetupArgs,
  daemonCall: DesktopDaemonCall = callDesktopDaemon,
): Promise<AgentSetupResult> {
  const r = rec(await daemonCall("daemon", "agent.setup", { ...args }, SETUP_TIMEOUT));
  return {
    ok: r.ok === true,
    preset: str(r.preset),
    scopes: names(r.scopes),
    skills: list(r.skills).map(rec).map((s) => ({ id: str(s.id), path: str(s.path), action: str(s.action) })),
    mcp: list(r.mcp).map(rec).map((m) => ({
      client: str(m.client),
      action: str(m.action),
      backup: str(m.backup),
      config: str(m.config),
      paste: str(m.paste),
    })),
  };
}

export async function listAgentTokens(daemonCall: DesktopDaemonCall = callDesktopDaemon): Promise<AgentToken[]> {
  const raw = await daemonCall("daemon", "agent.tokens.list", {}, TIMEOUT);
  if (!Array.isArray(raw)) throw new CoreError("internal", "agent.tokens.list: invalid reply");
  return raw.map(rec).map((t) => ({
    name: str(t.name),
    scopes: names(t.scopes),
    disabled: t.disabled === true,
    createdAt: str(t.createdAt),
  })).filter((t) => t.name !== "");
}

export async function createAgentToken(
  name: string,
  preset: AgentPreset,
  daemonCall: DesktopDaemonCall = callDesktopDaemon,
): Promise<AgentNewToken> {
  const r = rec(await daemonCall("daemon", "agent.tokens.create", { name, preset }, TIMEOUT));
  const token = str(r.token);
  if (token === "") throw new CoreError("internal", "agent.tokens.create: invalid reply");
  return { name: str(r.name) || name, scopes: names(r.scopes), token };
}

export async function revokeAgentToken(name: string, daemonCall: DesktopDaemonCall = callDesktopDaemon): Promise<void> {
  const r = rec(await daemonCall("daemon", "agent.tokens.revoke", { name }, TIMEOUT));
  if (r.ok !== true) throw new CoreError("internal", "agent.tokens.revoke: refused");
}

export async function agentConfigText(
  client: AgentGuideClient,
  daemonCall: DesktopDaemonCall = callDesktopDaemon,
): Promise<string> {
  const text = str(rec(await daemonCall("daemon", "agent.printConfig", { client }, TIMEOUT)).text);
  if (text === "") throw new CoreError("internal", "agent.printConfig: invalid reply");
  return text;
}
