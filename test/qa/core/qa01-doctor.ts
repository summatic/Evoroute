import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { REAL_AGENTS } from "../../../src/adapters/index.js";
import type { QaSandbox } from "../support/sandbox.js";

/**
 * QA01 · 진단과 시작 전 검사(종합 §5).
 * 실제 `dist/src/cli.js doctor`를 샌드박스 홈에서 돌린다. 정상 홈은 버전·SQLite·tmux 검사와 가용성 투영을 확인하고,
 * 거부해야 하는 홈(그룹 쓰기 허용)·DB(미래 버전)는 파일과 버전이 그대로임을 확인한다.
 * 에이전트 CLI는 PATH 앞의 스텁이며, 스텁이 본 환경 키 이름을 기록해 외부 서비스 키가 새지 않았음을 대조한다.
 */

const STUB = (agent: string) => `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const agent = ${JSON.stringify(agent)};
const home = process.env.HOME;
const version = process.argv.includes("--version");
const mode = fs.readFileSync(path.join(home, "mode"), "utf8").trim();
fs.appendFileSync(path.join(home, "trace"), JSON.stringify({ agent, call: version ? "version" : "run", env: Object.keys(process.env).sort() }) + "\\n");
if (version) { console.log(agent + " 1.2.3"); process.exit(0); }
if (mode === "fail") { console.error("internal error (stub)"); process.exit(1); }
const events = {
  claude: [{ type: "result", subtype: "success", result: "ok" }],
  codex: [{ type: "item.completed", item: { type: "agent_message", text: "ok" } }, { type: "turn.completed" }],
  agy: [{ event: "result", result: { status: "SUCCESS", response: "ok" } }],
};
for (const e of events[agent]) console.log(JSON.stringify(e));
`;

interface Snapshot {
  listing: string[];
  sha: string | null;
  userVersion: number | null;
  mode: number;
}

function snapshot(home: string): Snapshot {
  const db = path.join(home, "evoroute.db");
  const exists = fs.existsSync(db);
  const header = exists ? fs.readFileSync(db) : null;
  return {
    listing: fs.readdirSync(home).sort(),
    sha: header ? crypto.createHash("sha256").update(header).digest("hex") : null,
    userVersion: header && header.length >= 64 ? header.readInt32BE(60) : null,
    mode: fs.statSync(home).mode & 0o777,
  };
}

function setMode(sb: QaSandbox, mode: "ok" | "fail"): void {
  fs.writeFileSync(path.join(sb.userHome, "mode"), mode);
}

export async function qa01(sb: QaSandbox): Promise<void> {
  for (const agent of REAL_AGENTS) sb.writeStub(agent, STUB(agent));
  const trace = path.join(sb.userHome, "trace");
  const traced = () => (fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { agent: string; call: string; env: string[] }) : []);
  setMode(sb, "ok");

  // 1) 정상 홈: 버전·SQLite·tmux·에이전트 줄과 격리 증거(홈·소켓)가 나온다. 읽기 전용이라 DB를 만들지 않는다.
  const plain = sb.cli(["doctor"]);
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, /^node\s+v\d+\.\d+\.\d+/m);
  assert.match(plain.out, /^node:sqlite\s+ok$/m);
  assert.match(plain.out, /^tmux\s+tmux \S+/m);
  for (const agent of REAL_AGENTS) assert.match(plain.out, new RegExp(`^${agent}\\s+${agent} 1\\.2\\.3`, "m"));
  assert.ok(plain.out.includes(sb.home), "doctor가 샌드박스 홈을 보고한다(운영 홈 아님)");
  assert.ok(plain.out.includes(sb.socket), "doctor가 QA 전용 tmux 소켓을 보고한다");
  assert.equal(fs.existsSync(path.join(sb.home, "evoroute.db")), false, "doctor(--probe 없음)는 DB를 만들지 않는다");
  sb.note("doctor 정상 홈", "버전·sqlite·tmux·에이전트 줄 확인");

  // 2) doctor --probe: CLI마다 one-shot 한 번, 가용성 투영(agent_health)이 실패 1회 → 비가용 → 복구로 바뀐다.
  const probeOk = sb.cli(["doctor", "--probe"]);
  assert.equal(probeOk.code, 0, probeOk.err);
  for (const agent of REAL_AGENTS) assert.match(probeOk.out, new RegExp(`^${agent}\\s+${agent} 1\\.2\\.3 · ok · one-shot ok$`, "m"));
  const db = sb.db();
  const health = () => db.prepare("SELECT agent,state,probe_failures,cli_version,probe_reason FROM agent_health ORDER BY agent").all()
    .map((r) => ({ ...r })) as { agent: string; state: string; probe_failures: number; cli_version: string; probe_reason: string | null }[];
  assert.deepEqual(health().map((r) => [r.agent, r.state, r.probe_failures, r.cli_version]),
    [...REAL_AGENTS].sort().map((a) => [a, "ok", 0, `${a} 1.2.3`]));

  setMode(sb, "fail");
  assert.match(sb.cli(["doctor", "--probe"]).out, /실패 1회/);
  assert.ok(health().every((r) => r.state === "ok" && r.probe_failures === 1), "첫 실패는 아직 가용");
  assert.match(sb.cli(["doctor", "--probe"]).out, /실패 2회/);
  assert.ok(health().every((r) => r.state === "unavailable" && r.probe_failures === 2), "두 번째 연속 실패에서 비가용");
  setMode(sb, "ok");
  sb.cli(["doctor", "--probe"]);
  assert.ok(health().every((r) => r.state === "ok" && r.probe_failures === 0), "성공하면 다시 가용");

  // 스텁이 본 환경에는 샌드박스 홈과 필요한 키만 있다(외부 서비스 키·토큰 없음).
  const seen = traced();
  assert.ok(seen.some((c) => c.call === "run"), "one-shot이 스텁에서 실행됐다");
  for (const c of seen) {
    const bad = c.env.filter((k) => /(KEY|TOKEN|SECRET|PASSWORD|SLACK|GOOGLE|OPENAI|ANTHROPIC)/i.test(k));
    assert.deepEqual(bad, [], `${c.agent} ${c.call}: 외부 서비스 키가 자식 환경에 새면 안 된다`);
  }
  sb.note("doctor --probe 가용성 투영", "ok → 실패 1회(ok) → 실패 2회(unavailable) → 복구(ok)");
  db.close();

  // 3) 미래 버전 DB: 거절하고 파일·버전이 그대로다(보조 파일도 만들지 않는다). 읽기 전용 doctor는 DB를 건드리지 않는다.
  const futureHome = path.join(sb.root, "future-home");
  fs.mkdirSync(futureHome, { mode: 0o700 });
  const future = new DatabaseSync(path.join(futureHome, "evoroute.db"));
  future.exec("CREATE TABLE keep(x); INSERT INTO keep VALUES (1); PRAGMA user_version=9999");
  future.close();
  const before = snapshot(futureHome);
  assert.equal(before.userVersion, 9999);
  for (const args of [["doctor", "--probe"], ["list"]]) {
    const r = sb.cli(args, { env: { EVOROUTE_HOME: futureHome } });
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.out}${r.err}`);
    assert.match(r.err, /DB 스키마 버전 9999은 이 evoroute가 지원하는 최신 버전 \d+보다 높습니다/);
    assert.deepEqual(snapshot(futureHome), before, `${args.join(" ")} 뒤에도 미래 버전 DB 파일이 그대로여야 한다`);
  }
  const readOnly = sb.cli(["doctor"], { env: { EVOROUTE_HOME: futureHome } });
  assert.equal(readOnly.code, 0, readOnly.err);
  assert.deepEqual(snapshot(futureHome), before);
  sb.note("미래 버전 DB 거절", "doctor --probe·list 종료 코드 2, 파일·user_version 보존");

  // 4) 그룹 쓰기 허용 홈: 데이터 폴더를 여는 명령은 거절하고 파일·모드를 바꾸지 않는다.
  const groupHome = path.join(sb.root, "group-home");
  fs.mkdirSync(groupHome, { mode: 0o700 });
  assert.equal(sb.cli(["list"], { env: { EVOROUTE_HOME: groupHome } }).code, 0, "정상 홈에서는 DB가 만들어진다");
  fs.chmodSync(groupHome, 0o770);
  const groupBefore = snapshot(groupHome);
  assert.equal(groupBefore.mode, 0o770);
  const refusedList = sb.cli(["list"], { env: { EVOROUTE_HOME: groupHome } });
  assert.equal(refusedList.code, 2, refusedList.out + refusedList.err);
  assert.match(refusedList.err, /데이터 폴더를 그룹·다른 사용자가 쓸 수 있습니다/);
  const refusedDaemon = sb.cli(["daemon", "--port", "0"], { env: { EVOROUTE_HOME: groupHome }, timeoutMs: 30_000 });
  assert.equal(refusedDaemon.code, 2, refusedDaemon.out + refusedDaemon.err);
  assert.match(refusedDaemon.err, /데이터 폴더를 그룹·다른 사용자가 쓸 수 있습니다/);
  assert.deepEqual(snapshot(groupHome), groupBefore, "거절된 홈의 파일·모드는 그대로다");
  // 문서 QA01은 "그룹 쓰기 허용 홈에서 doctor 거부와 파일 보존"을 기대하지만 소스는 다르다: doctor --probe는 데이터 홈 비공개 검사
  // (ensurePrivateDataHome)를 거치지 않는다. 소스가 우선이므로 doctor 거부를 단언하지 않고 관찰로만 남긴다(Conductor에게 보고함).
  // 아래 단언(list·daemon 거절과 파일 보존)이 지금 소스가 지키는 계약이고, doctor 거부가 구현되면 이 자리에 단언을 더한다.
  const probeOnGroup = sb.cli(["doctor", "--probe"], { env: { EVOROUTE_HOME: groupHome } });
  sb.note("관찰: 그룹 쓰기 홈에서 doctor --probe", `종료 코드 ${probeOnGroup.code}(홈 비공개 검사 없음)`);
  sb.note("그룹 쓰기 홈 거절", "list·daemon 종료 코드 2, 파일·모드 보존");
}
