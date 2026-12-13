import type { OpsClaim, OpsCompleteInput } from "@oj/shared";
import { OPS_OUTPUT_JSON_SCHEMA, opsAgentOutputSchema, validateOpsEvidence } from "@oj/shared";
import { buildPrompt, checkCodexAuth, executeCodexJson, type CodexOptions } from "./codex.js";
import { selectedOpsModel } from "./model.js";
import { agyBinary, agyHome, checkAgyAuth, executeAgyJson, selectedAgyModel } from "./agy.js";

/** Which local CLI runs JudgeOps model calls. Antigravity (`agy`, Google sign-in) is the default; Codex
 * (ChatGPT sign-in) stays available with JUDGEOPS_PROVIDER=codex. Neither falls back to an API key. */
export type OpsProvider = "antigravity" | "codex";
export function opsProvider(env: NodeJS.ProcessEnv = process.env): OpsProvider {
  const value = env.JUDGEOPS_PROVIDER ?? "antigravity";
  if (value !== "antigravity" && value !== "codex") throw new Error("JUDGEOPS_PROVIDER must be antigravity or codex");
  return value;
}
export function opsModel(env: NodeJS.ProcessEnv = process.env) {
  return opsProvider(env) === "codex" ? selectedOpsModel(env.JUDGEOPS_CODEX_MODEL) : selectedAgyModel(env.JUDGEOPS_AGY_MODEL);
}
export function describeOpsProvider(env: NodeJS.ProcessEnv = process.env) {
  return opsProvider(env) === "codex" ? "Codex with ChatGPT sign-in" : "Antigravity CLI with Google sign-in";
}
export function opsSignInHint(env: NodeJS.ProcessEnv = process.env) {
  return opsProvider(env) === "codex"
    ? "Codex ChatGPT sign-in is required. Run codex login and restart."
    : `Antigravity sign-in is required. In a terminal run: HOME=${agyHome(env)} ${agyBinary(env)}  (sign in with Google, then /exit) and restart.`;
}
export function checkOpsAuth(env: NodeJS.ProcessEnv = process.env) {
  return opsProvider(env) === "codex" ? checkCodexAuth() : checkAgyAuth();
}
export function executeOpsJson<T>(prompt: string, schema: unknown, validate: (value: unknown) => T, signal: AbortSignal, options: CodexOptions = {}) {
  const model = options.model ?? opsModel();
  return opsProvider() === "codex"
    ? executeCodexJson(prompt, schema, validate, signal, { ...options, model })
    : executeAgyJson(prompt, schema, validate, signal, { ...options, model });
}
export async function executeOpsStage(task: OpsClaim, signal: AbortSignal, options: CodexOptions = {}): Promise<OpsCompleteInput> {
  const result = await executeOpsJson(buildPrompt(task), OPS_OUTPUT_JSON_SCHEMA, value => {
    const output = opsAgentOutputSchema.parse(value);
    validateOpsEvidence(output, task.run.evidence, task.role); return output;
  }, signal, options);
  return { lease: task.lease, step: task.step, ...result };
}
