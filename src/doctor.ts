import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAdapter, REAL_AGENTS } from "./adapters/index.js";
import type { Config } from "./config.js";
import { openDb, tx } from "./db/db.js";
import { launched } from "./launcher.js";
import { agentEnvironment } from "./runner/agent-env.js";
import { clearQuota, recordQuota } from "./runner/quota.js";
import { resolveExecutable } from "./runner/runner.js";

const PROMPT = "Reply with only the word ok. Do not use tools or inspect any files.";
const OUTPUT_LIMIT = 256 * 1024;

interface CommandResult {
  stdout: string;
  stderr: string;
  failure: string | null;
}

function runCommand(
  argv: readonly string[], cwd: string, env: Record<string, string>, timeoutMs: number,
  input?: string, signInWait?: (stderr: string) => boolean,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const grouped = process.platform !== "win32";
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: grouped,
    });
    let stdout = "";
    let stderr = "";
    let failure: string | null = null;
    const stop = (reason: string) => {
      if (failure !== null) return;
      failure = reason;
      if (child.pid) {
        try { process.kill(grouped ? -child.pid : child.pid, "SIGKILL"); } catch { /* 이미 종료 */ }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    child.stdin.on("error", () => {}); // 먼저 종료하는 CLI도 있다.
    child.stdin.end(input);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > OUTPUT_LIMIT) stop("output_limit");
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      if (signInWait?.(stderr)) stop("sign_in");
      else if (stderr.length > OUTPUT_LIMIT) stop("output_limit");
    });
    child.once("error", (e: NodeJS.ErrnoException) => {
      failure ??= e.code === "ENOENT" ? "missing" : "launch";
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (child.pid) {
        try { process.kill(grouped ? -child.pid : child.pid, "SIGKILL"); } catch { /* 이미 종료 */ }
      }
      resolve({ stdout, stderr, failure: failure ?? (code === 0 ? null : `exit_${code ?? "signal"}`) });
    });
  });
}

async function probeAgent(agent: string, cfg: Config) {
  const adapter = getAdapter(agent);
  const env = agentEnvironment(cfg.userHome, cfg.accounts);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-probe-"));
  try {
    // 대신 띄우는 실행 파일이 있으면 없는 CLI가 그 실행 파일의 실패로 보이므로 먼저 확인한다.
    const missing = resolveExecutable(agent) === null;
    const start = (argv: readonly string[]) => (missing ? argv : launched(argv[0]!, argv.slice(1)).flat());
    const ver = await runCommand(start([agent, ...adapter.versionArgs]), cwd, env, 10_000);
    const versionLine = (ver.stdout || ver.stderr).trim().split(/\r?\n/, 1)[0]?.slice(0, 120);
    const version = ver.failure ? null : versionLine?.replace(/[\u0000-\u001f\u007f]/g, "") || null;
    const plan = adapter.build({ promptText: PROMPT, cwd, runDir: cwd, profile: "read-only", externalSandbox: cfg.externalSandbox });
    const run = await runCommand(start(plan.argv), cwd, env, 30_000,
      plan.promptVia === "stdin" ? PROMPT : undefined, adapter.isWaitingForSignIn);
    const parsed = adapter.parse(run.stdout, { stderr: run.stderr });
    const hint = run.failure === "sign_in" ? "sign_in" : parsed.ok === true ? undefined : parsed.hint;
    const limited = hint === "limit";
    const failure = limited ? null : hint ?? run.failure ?? ver.failure
      ?? (!version ? "version_missing" : parsed.ok !== true ? "unexpected_result" : null);
    const reason = limited ? "limit" : failure ?? (/^ok$/i.test(parsed.finalText.trim()) ? null : "unexpected_reply");
    return { agent, version, failure, reason, quotaResetAt: parsed.quotaResetAt };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

export async function probeAvailability(cfg: Config, agents: readonly string[] = REAL_AGENTS) {
  const targets = agents.length ? [...new Set(agents)] : [...REAL_AGENTS];
  const db = openDb(cfg.dbPath);
  try {
    const results = await Promise.allSettled(targets.map(async (name) => {
      const { agent, version, failure, reason, quotaResetAt } = await probeAgent(name, cfg);
      return tx(db, () => {
        const now = Date.now();
        if (reason === "limit") recordQuota(db, agent, null, now, cfg.limits.quota_cooldown_minutes, quotaResetAt);
        else if (!failure) clearQuota(db, agent, now);
        const row = db.prepare(`INSERT INTO agent_health
          (agent,model,state,cli_version,checked_at,probe_failures,probe_checked_at,probe_reason)
          VALUES (?,'*','ok',?,?,?,?,?)
          ON CONFLICT(agent,model) DO UPDATE SET
            state=CASE
              WHEN excluded.probe_failures>0 AND (agent_health.probe_failures>=1 OR agent_health.state='unavailable') THEN 'unavailable'
              WHEN agent_health.cooldown_until>excluded.probe_checked_at THEN 'cooldown'
              ELSE 'ok'
            END,
            cli_version=coalesce(excluded.cli_version,agent_health.cli_version), checked_at=excluded.checked_at,
            probe_failures=CASE WHEN excluded.probe_failures=0 THEN 0 ELSE min(2,agent_health.probe_failures+1) END,
            probe_checked_at=excluded.probe_checked_at, probe_reason=excluded.probe_reason
          RETURNING state, probe_failures`).get(agent, version, now, failure ? 1 : 0, now, reason)!;
        return { agent, version, failure, reason, state: row.state, streak: row.probe_failures };
      });
    }));
    return results.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
  } finally {
    db.close();
  }
}
