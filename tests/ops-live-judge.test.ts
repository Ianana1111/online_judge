import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyLiveJudge } from "../apps/ops-runner/src/verification";

// Stand-ins for the Railway and Docker CLIs. Redis has no public URL, as in production.
const railway = (variables: object) => `#!/usr/bin/env node
const all = ${JSON.stringify(variables)}; console.log(JSON.stringify(all[process.argv[process.argv.indexOf('--service') + 1]] ?? {}));`;
const docker = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), args = process.argv.slice(2);
if (args[0] === 'run') {
  fs.writeFileSync(path.join(path.dirname(process.argv[1]), 'seen.json'), JSON.stringify({ args, env: fs.readFileSync(args[args.indexOf('--env-file') + 1], 'utf8') }));
  console.log(JSON.stringify({ event: 'judgeops-canary', checks: [{ name: 'live-cpp17-judge', status: 'PASS', durationMs: 1, detail: '' }] }));
}`;

describe("JudgeOps live judge check", () => {
  const path = process.env.PATH; let dir: string;
  const judge = { VERCEL_TOKEN: "vercel-secret", VERCEL_PROJECT_ID: "p", VERCEL_TEAM_ID: "t", JUDGE_SANDBOX_SNAPSHOT_ID: "snap" };
  const install = async (variables: object) => { await writeFile(join(dir, "railway"), railway(variables), { mode: 0o700 }); await writeFile(join(dir, "docker"), docker, { mode: 0o700 }); };
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "judgeops-live-test-")); process.env.PATH = `${dir}:${path}`; });
  afterEach(async () => { process.env.PATH = path; await rm(dir, { recursive: true, force: true }); });

  it("runs without a public Redis, using a throwaway one inside the container", async () => {
    await install({ judge, Postgres: { DATABASE_PUBLIC_URL: "postgresql://user:db-secret@db/x" }, Redis: { REDIS_URL: "redis://private" } });
    expect(await verifyLiveJudge("judgeops-checks:abc", new AbortController().signal)).toMatchObject([{ name: "live-cpp17-judge", status: "PASS" }]);
    const seen = JSON.parse(await readFile(join(dir, "seen.json"), "utf8"));
    expect(seen.env).toContain("REDIS_URL=redis://127.0.0.1:6379");
    const command = seen.args.at(-1);
    expect(command).toContain("redis-server --bind 127.0.0.1"); expect(command).toContain("live-judge-canary.ts");
    expect(seen.args.join(" ")).not.toMatch(/vercel-secret|db-secret/);
  });
  it("still refuses to run when a required setting is missing", async () => {
    await install({ judge, Postgres: {}, Redis: {} });
    await expect(verifyLiveJudge("judgeops-checks:abc", new AbortController().signal)).rejects.toThrow("CANARY_CONFIGURATION_MISSING");
  });
});
