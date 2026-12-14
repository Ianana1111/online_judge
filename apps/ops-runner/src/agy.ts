import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { OpsFailure } from "@oj/shared";
import { classifyCodexFailure, RunnerFailure, type CodexOptions } from "./codex.js";

// Antigravity CLI (`agy`), signed in with the owner's Google account. No API key, no paid-credit fallback.
export const AGY_OPS_MODEL = "gemini-4-neon-high";
export function selectedAgyModel(requested?: string) {
  if (!requested) return AGY_OPS_MODEL;
  if (!/^[a-z][a-z0-9.-]{1,60}$/.test(requested)) throw new Error("JUDGEOPS_AGY_MODEL must be a model id from `agy models`");
  return requested;
}
/** JudgeOps runs agy with its own HOME, so the owner's personal plugins, MCP servers, skills, hooks,
 * rules and conversation history never load, and JudgeOps never writes into them. */
export function agyHome(env: NodeJS.ProcessEnv = process.env) {
  return env.JUDGEOPS_AGY_HOME || join(homedir(), ".judgeops", "agy-home");
}
export function agyBinary(env: NodeJS.ProcessEnv = process.env) {
  return env.JUDGEOPS_AGY_BINARY || join(homedir(), ".local", "bin", "agy");
}

// Deny beats ask and allow in every mode, so the model can't run commands, touch files, browse or use MCP.
export const AGY_DENY_ALL = ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"];
export const AGY_SETTINGS = {
  agentMode: "",
  toolPermission: "strict",
  permissions: { allow: [], ask: [], deny: AGY_DENY_ALL },
  enableTerminalSandbox: true,
  allowNonWorkspaceAccess: false,
  disableSlashCommands: true,
  useG1Credits: false,
  notifications: false,
  showFeedbackSurvey: false,
  historySize: 0,
};

/** The deny list doesn't cover every agy tool (web search and subagents ran in a live probe), so JudgeOps
 * also runs as a custom agent whose tool list holds only `finish`. An empty list would mean "all tools". */
export const AGY_AGENT_NAME = "judgeops";
export const AGY_AGENT = `---
name: ${AGY_AGENT_NAME}
description: JudgeOps analyst. Answers only from the data in the prompt; has no tools.
tools: [finish]
mainAgent: true
subagent: false
commandExecutionPolicy: "off"
mcpServers: []
skills: []
plugins: []
---
You analyze the structured operations evidence given in the prompt and answer with the requested JSON only. You have no tools: never search, browse, run commands, read or write files, or start subagents.
`;

// Same rule as Codex: provider/API keys, cloud credentials and the JudgeOps bearer token never reach the CLI.
export function agyEnvironment(home: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(["PATH", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"].filter(key => env[key]).map(key => [key, env[key]])), HOME: home };
}
export function agyArgs(schemaPath: string, settingsPath: string, model?: string, timeoutSeconds = 230) {
  return ["--input-format", "stream-json", "--output-format", "stream-json", "--json-schema", schemaPath, "--settings", settingsPath,
    "--model", selectedAgyModel(model), "--agent", AGY_AGENT_NAME, "--disable-slash-commands", "--sandbox", "--print-timeout", `${timeoutSeconds}s`];
}

export function classifyAgyFailure(message: string): OpsFailure {
  if (/RESOURCE_EXHAUSTED|\b429\b|quota|rate.?limit|credits/i.test(message)) return "QUOTA";
  if (/not logged in|sign in|authentication required|UNAUTHENTICATED|invalid_grant|\b401\b/i.test(message)) return "AUTH";
  return classifyCodexFailure(message);
}

/** macOS looks for the keychain under HOME. Without one there, every hourly token refresh opens a
 * "Keychain Not Found" dialog on the owner's screen. Give the JudgeOps home its own keychain and unlock it
 * (it locks on restart), so agy never prompts and never touches the owner's login keychain. The password sits
 * beside it, readable only by the owner: the same protection as agy's own token file in this home. */
async function prepareAgyKeychain(home: string) {
  if (process.platform !== "darwin" || resolvePath(home) === resolvePath(homedir())) return;
  const directory = join(home, "Library", "Keychains");
  const keychain = join(directory, "login.keychain-db"), passwordFile = join(home, "keychain-password");
  const security = (...args: string[]) => promisify(execFile)("/usr/bin/security", args, { env: agyEnvironment(home), timeout: 10_000 });
  const exists = await access(keychain).then(() => true, () => false);
  if (!exists) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const password = randomBytes(24).toString("hex");
    await writeFile(passwordFile, password, { mode: 0o600 });
    await security("create-keychain", "-p", password, keychain);
    await security("set-keychain-settings", keychain); // no auto-lock
  }
  await security("unlock-keychain", "-p", await readFile(passwordFile, "utf8"), keychain);
}

export async function prepareAgyHome(home = agyHome()) {
  const cli = join(home, ".gemini", "antigravity-cli"), config = join(home, ".gemini", "config");
  await mkdir(cli, { recursive: true, mode: 0o700 }); await mkdir(config, { recursive: true, mode: 0o700 });
  await writeFile(join(cli, "settings.json"), JSON.stringify(AGY_SETTINGS, null, 2), { mode: 0o600 });
  await writeFile(join(config, "mcp_config.json"), JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
  await mkdir(join(config, "agents"), { recursive: true, mode: 0o700 });
  await writeFile(join(config, "agents", `${AGY_AGENT_NAME}.md`), AGY_AGENT, { mode: 0o600 });
  // agy can still sign in from its token file, so a keychain problem must not stop JudgeOps. Never log the
  // error itself: it contains the command line, including the password.
  await prepareAgyKeychain(home).catch(() => console.error("JudgeOps keychain is unavailable; macOS may show a keychain dialog."));
}

function stop(child: ReturnType<typeof spawn>) {
  if (!child.pid) return;
  try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  const timer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); } }, 1500);
  timer.unref(); child.once("close", () => clearTimeout(timer));
}
function collect(child: ReturnType<typeof spawn>, onLine: (line: string) => void, limit = 2_000_000) {
  let buffer = "", bytes = 0, stderr = "";
  child.stdout!.on("data", data => {
    bytes += data.length; if (bytes > limit) { stop(child); return; }
    buffer += data.toString(); let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) { onLine(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
  });
  child.stderr!.on("data", data => { stderr = (stderr + data.toString()).slice(-16_384); });
  return { flush: () => { if (buffer.trim()) onLine(buffer); buffer = ""; }, stderr: () => stderr };
}

let authCheckedAt = 0;
type AuthCheckOptions = { binary?: string; home?: string; force?: boolean; attempts?: number; retryDelayMs?: number; online?: () => Promise<boolean> };
const googleReachable = () => lookup("oauth2.googleapis.com").then(() => true, () => false);
/** Lists models (no model request) to confirm the JudgeOps home is signed in; cached for 10 minutes.
 * agy also says "sign in" when the Mac is offline or the keychain is slow, so retry, and report
 * AUTH only when Google is reachable. Otherwise it is a temporary EXECUTOR_ERROR. */
export async function checkAgyAuth(options: AuthCheckOptions = {}) {
  if (!options.force && Date.now() - authCheckedAt < 600_000) return;
  const attempts = options.attempts ?? 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (await listsModels(options)) { authCheckedAt = Date.now(); return; }
    if (attempt < attempts) await delay(options.retryDelayMs ?? 5_000);
  }
  throw new RunnerFailure(await (options.online ?? googleReachable)() ? "AUTH" : "EXECUTOR_ERROR");
}
async function listsModels(options: AuthCheckOptions) {
  const home = options.home ?? agyHome(); await prepareAgyHome(home);
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(options.binary ?? agyBinary(), ["models"], { cwd: home, env: agyEnvironment(home), stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = ""; const io = collect(child, line => { out += line + "\n"; });
    const timer = setTimeout(() => stop(child), 60_000);
    child.once("error", () => { clearTimeout(timer); reject(new RunnerFailure("AUTH")); });
    child.once("close", () => { clearTimeout(timer); io.flush(); resolve(out + io.stderr()); });
  });
  return !/sign in|not logged in|authentication required/i.test(output) && /^\S+\t/m.test(output);
}

type AgyEvent = {
  event?: string;
  init?: { tools?: unknown; model?: string };
  step_update?: { step_type?: string; state?: string; tool_name?: string; tool_info?: unknown; subagent_info?: unknown; text_delta?: string };
  result?: { status?: string; error?: unknown; response?: string; structured_output?: unknown; usage?: { input_tokens?: number; output_tokens?: number; thinking_tokens?: number } };
};
export type AgyOptions = CodexOptions & { agyHome?: string };

export async function executeAgyJson<T>(prompt: string, schema: unknown, validate: (value: unknown) => T, signal: AbortSignal, options: AgyOptions = {}): Promise<{ output: T; model: string; inputTokens: number; outputTokens: number }> {
  if (signal.aborted) throw new RunnerFailure("INTERRUPTED");
  const home = options.agyHome ?? agyHome(), model = selectedAgyModel(options.model);
  const workspace = await mkdtemp(join(tmpdir(), "judgeops-")), control = await mkdtemp(join(tmpdir(), "judgeops-ctl-"));
  const schemaPath = join(control, "schema.json"), settingsPath = join(control, "settings.json");
  const timeoutMs = options.timeoutMs ?? 240_000;
  try {
    await prepareAgyHome(home);
    await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
    await writeFile(settingsPath, JSON.stringify(AGY_SETTINGS), { mode: 0o600 });
    let result: AgyEvent["result"] | undefined, text = "";
    await new Promise<void>((resolve, reject) => {
      const child = spawn(options.binary ?? agyBinary(), agyArgs(schemaPath, settingsPath, model, Math.max(10, Math.floor(timeoutMs / 1000) - 10)), {
        cwd: workspace, env: agyEnvironment(home), stdio: ["pipe", "pipe", "pipe"], detached: true,
      });
      let failure: OpsFailure | undefined, diagnostic = "";
      const fail = (code: OpsFailure, message?: string) => { if (message) options.diagnostic?.(message); failure ??= code; stop(child); };
      const abort = () => fail("INTERRUPTED");
      signal.addEventListener("abort", abort, { once: true });
      const timeout = setTimeout(() => fail("TIMEOUT"), timeoutMs);
      const io = collect(child, line => {
        if (!line.trim()) return;
        let event: AgyEvent;
        try { event = JSON.parse(line); } catch { diagnostic = (diagnostic + line).slice(-16_384); return; }
        const step = event.step_update;
        // Fail closed: every tool is denied, so any tool or subagent step means isolation didn't hold.
        if (step && (step.step_type === "tool" || step.tool_name || step.tool_info || step.subagent_info)) return fail("INVALID_OUTPUT", `Unexpected agy tool step: ${String(step.tool_name ?? step.step_type).slice(0, 60)}`);
        if (step?.step_type === "agent_response" && typeof step.text_delta === "string") text += step.text_delta;
        if (text.length > Math.min(options.maxBytes ?? 48_000, 160_000)) return fail("INVALID_OUTPUT", "agy response too large");
        if (event.event === "result") { result = event.result; child.stdin!.end(); }
      });
      child.stdin!.on("error", () => {});
      child.once("error", () => { clearTimeout(timeout); signal.removeEventListener("abort", abort); reject(new RunnerFailure("EXECUTOR_ERROR")); });
      child.once("close", code => {
        clearTimeout(timeout); signal.removeEventListener("abort", abort); io.flush();
        const detail = `${diagnostic}${io.stderr()}${result?.error ? JSON.stringify(result.error) : ""}`;
        if (failure) reject(new RunnerFailure(failure));
        else if (result?.status !== "SUCCESS") { options.diagnostic?.(`agy exited ${code} status ${String(result?.status)}: ${detail.slice(-400)}`); reject(new RunnerFailure(classifyAgyFailure(detail))); }
        else resolve();
      });
      child.stdin!.write(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");
    });
    try {
      const raw = result?.structured_output ?? JSON.parse(result?.response ?? text);
      const usage = result?.usage ?? {};
      return { output: validate(raw), inputTokens: usage.input_tokens ?? 0, outputTokens: (usage.output_tokens ?? 0) + (usage.thinking_tokens ?? 0), model };
    } catch (error) {
      const issues = (error as { issues?: { path: (string | number)[]; code: string }[] }).issues;
      options.diagnostic?.(issues ? `Output schema: ${issues.map(i => `${i.path.join(".")}:${i.code}`).join(", ")}` : "Output JSON or evidence validation failed");
      throw new RunnerFailure("INVALID_OUTPUT");
    }
  } finally { await Promise.all([rm(workspace, { recursive: true, force: true }), rm(control, { recursive: true, force: true })]); }
}
