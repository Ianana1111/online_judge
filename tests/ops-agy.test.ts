import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_DENY_ALL, agyArgs, agyEnvironment, checkAgyAuth, classifyAgyFailure, executeAgyJson, prepareAgyHome, selectedAgyModel } from "../apps/ops-runner/src/agy";
import { buildPrompt } from "../apps/ops-runner/src/codex";
import { opsProvider } from "../apps/ops-runner/src/provider";
import { opsAgentOutputSchema, type OpsClaim } from "../packages/shared/src/agentOps";

const answer = { ok: true, note: "完成" };
// Stand-in for the Antigravity CLI: records how it was called, then prints stream-json events in agy's format.
function fakeAgy(events: object[], modelsOutput = "gemini-4-neon-high\tGemini 4 Neon (High)") {
  return `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const record = (extra) => fs.writeFileSync(path.join(path.dirname(process.argv[1]), 'seen.json'), JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), ...extra }));
if (process.argv[2] === 'models') { record({}); console.log('Fetching available models...'); console.log(${JSON.stringify(modelsOutput)}); process.exit(0); }
let input = '', sent = false;
process.stdin.on('data', d => { input += d; if (!sent && input.includes('\\n')) { sent = true;
  const arg = f => process.argv[process.argv.indexOf(f) + 1];
  record({ input, schema: fs.readFileSync(arg('--json-schema'), 'utf8'), sessionSettings: JSON.parse(fs.readFileSync(arg('--settings'), 'utf8')),
    homeSettings: JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.gemini/antigravity-cli/settings.json'), 'utf8')),
    homeMcp: JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.gemini/config/mcp_config.json'), 'utf8')),
    agent: fs.readFileSync(path.join(process.env.HOME, '.gemini/config/agents/judgeops.md'), 'utf8') });
  for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e)); } });
process.stdin.on('end', () => process.exit(0));`;
}
const c = "conv-1";
const step = (extra: object) => ({ event: "step_update", step_update: { conversation_id: c, state: "DONE", ...extra } });
const init = { event: "init", conversation_id: c, init: { cwd: "/tmp/x", tools: ["run_command"], permission_mode: "request-review" } };
const success = (extraSteps: object[] = []) => [init, step({ step_index: 0, step_type: "user_input" }), ...extraSteps,
  step({ step_index: 2, step_type: "agent_response", text_delta: JSON.stringify(answer) }),
  { event: "result", result: { conversation_id: c, status: "SUCCESS", response: JSON.stringify(answer), structured_output: answer, usage: { input_tokens: 11, output_tokens: 22, thinking_tokens: 5 } } }];

async function withFake(events: object[], run: (binary: string, home: string, dir: string) => Promise<void>, modelsOutput?: string) {
  const dir = await mkdtemp(join(tmpdir(), "judgeops-agy-test-"));
  try {
    const binary = join(dir, "agy");
    await writeFile(binary, fakeAgy(events, modelsOutput), { mode: 0o700 });
    await run(binary, join(dir, "home"), dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
const run = (binary: string, home: string) => executeAgyJson("分析", { type: "object" }, v => v as typeof answer, new AbortController().signal, { binary, agyHome: home, timeoutMs: 20_000 });

describe("JudgeOps Antigravity executor", () => {
  it("returns the schema-checked answer and runs isolated with every tool denied", async () => {
    await withFake(success(), async (binary, home, dir) => {
      expect(await run(binary, home)).toEqual({ output: answer, inputTokens: 11, outputTokens: 27, model: "gemini-4-neon-high" });
      const seen = JSON.parse(await readFile(join(dir, "seen.json"), "utf8"));
      expect(JSON.parse(seen.input)).toEqual({ event: "user", message: { content: "分析" } });
      expect(JSON.parse(seen.schema)).toEqual({ type: "object" });
      expect(seen.env.HOME).toBe(home);
      expect(seen.cwd).not.toBe(process.cwd());
      for (const settings of [seen.sessionSettings, seen.homeSettings]) {
        expect(settings.permissions.deny).toEqual(expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "mcp(*)"]));
        expect(settings).toMatchObject({ toolPermission: "strict", useG1Credits: false, disableSlashCommands: true });
      }
      expect(seen.homeMcp).toEqual({ mcpServers: {} });
      expect(seen.agent).toMatch(/^tools: \[finish\]$/m);
      expect(seen.argv).toEqual(expect.arrayContaining(["--agent", "judgeops"]));
      expect(seen.argv).toEqual(expect.arrayContaining(["--sandbox", "--disable-slash-commands", "--model", "gemini-4-neon-high"]));
      expect(seen.argv).not.toContain("--dangerously-skip-permissions");
    });
  });
  it("fails closed on any tool or subagent step", async () => {
    await withFake(success([step({ step_index: 1, step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "ls" } } })]), async (binary, home) => {
      await expect(run(binary, home)).rejects.toMatchObject({ code: "INVALID_OUTPUT" });
    });
    await withFake(success([step({ step_index: 1, step_type: "agent_response", subagent_info: { subagents: [{ type_name: "browser" }] } })]), async (binary, home) => {
      await expect(run(binary, home)).rejects.toMatchObject({ code: "INVALID_OUTPUT" });
    });
  });
  it("maps failed runs to quota and sign-in errors, and rejects answers that fail validation", async () => {
    await withFake([init, { event: "result", result: { conversation_id: c, status: "ERROR", error: "429 RESOURCE_EXHAUSTED: model quota exceeded" } }], async (binary, home) => {
      await expect(run(binary, home)).rejects.toMatchObject({ code: "QUOTA" });
    });
    await withFake(success(), async (binary, home) => {
      await expect(executeAgyJson("x", {}, () => { throw new Error("bad"); }, new AbortController().signal, { binary, agyHome: home })).rejects.toMatchObject({ code: "INVALID_OUTPUT" });
    });
    expect(classifyAgyFailure("error getting token source: You are not logged into Antigravity.")).toBe("AUTH");
  });
  it("checks sign-in by listing models in the JudgeOps home", async () => {
    await withFake([], async (binary, home) => {
      await expect(checkAgyAuth({ binary, home, force: true })).resolves.toBeUndefined();
    });
    await withFake([], async (binary, home) => {
      const options = { binary, home, force: true, attempts: 2, retryDelayMs: 1 };
      await expect(checkAgyAuth({ ...options, online: async () => true })).rejects.toMatchObject({ code: "AUTH" });
      // agy prints the same message when the Mac is offline: that must not ask the owner to sign in again.
      await expect(checkAgyAuth({ ...options, online: async () => false })).rejects.toMatchObject({ code: "EXECUTOR_ERROR" });
    }, "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.");
  });
  // Without a keychain under its HOME, agy makes macOS show "Keychain Not Found" at every token refresh.
  it.runIf(process.platform === "darwin")("gives the JudgeOps home its own keychain and leaves the owner's alone", async () => {
    const security = (home: string | undefined, ...args: string[]) => execFileSync("/usr/bin/security", args, { encoding: "utf8", env: { ...process.env, ...(home && { HOME: home }) } });
    const ownerKeychains = () => security(undefined, "default-keychain") + security(undefined, "list-keychains");
    const before = ownerKeychains();
    const home = await mkdtemp(join(tmpdir(), "judgeops-keychain-test-"));
    try {
      await prepareAgyHome(home);
      const keychain = join(home, "Library/Keychains/login.keychain-db");
      expect(security(home, "default-keychain")).toContain(keychain);
      expect((await stat(join(home, "keychain-password"))).mode & 0o777).toBe(0o600);
      security(home, "add-generic-password", "-s", "judgeops-test", "-a", "a", "-w", "kept");
      security(home, "lock-keychain", keychain); // what a restart does
      await prepareAgyHome(home);
      expect(security(home, "find-generic-password", "-s", "judgeops-test", "-w").trim()).toBe("kept");
      expect(ownerKeychains()).toBe(before);
    } finally { await rm(home, { recursive: true, force: true }); }
  });
  it("tells the model every list limit the validator enforces", () => {
    const item = { title: "t", detail: "d", risk: "READ_ONLY" as const };
    const output = { summary: "s", specialist: "SRE" as const, findings: [], hypotheses: [], actions: Array(6).fill(item), limitations: [], review: "NOT_REVIEWED" as const };
    expect(opsAgentOutputSchema.safeParse(output).success).toBe(true);
    expect(opsAgentOutputSchema.safeParse({ ...output, actions: Array(7).fill(item) }).success).toBe(false);
    const prompt = buildPrompt({ role: "SRE", run: { title: "t", kind: "MANUAL", evidence: [], steps: [] } } as unknown as OpsClaim);
    for (const limit of ["findings 最多 10 項", "hypotheses 最多 6 項", "actions 最多 6 項", "limitations 最多 8 項"]) expect(prompt).toContain(limit);
  });
  it("keeps secrets out of the CLI and validates configuration", () => {
    expect(agyEnvironment("/j", { HOME: "/real", PATH: "/bin", GEMINI_API_KEY: "s", GOOGLE_API_KEY: "s", JUDGEOPS_RUNNER_TOKEN: "s", DATABASE_URL: "s" })).toEqual({ HOME: "/j", PATH: "/bin" });
    expect(agyArgs("/s", "/t")).not.toContain("--dangerously-skip-permissions");
    expect(AGY_DENY_ALL).toContain("mcp(*)");
    expect(() => selectedAgyModel("x; rm -rf /")).toThrow(); expect(selectedAgyModel("gemini-4-hydrogen-high")).toBe("gemini-4-hydrogen-high");
    expect(opsProvider({})).toBe("antigravity"); expect(opsProvider({ JUDGEOPS_PROVIDER: "codex" })).toBe("codex");
    expect(() => opsProvider({ JUDGEOPS_PROVIDER: "gemini" })).toThrow();
  });
});
