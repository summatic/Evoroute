import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { OpsEvalReport } from "../eval/ops-eval.js";
import { stripNodeWarnings, waitFor } from "./helpers.js";

const REPO = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const EVAL_SCRIPT = path.join(REPO, "dist", "eval", "ops-eval.js");
const DEPLOY_SCRIPT = path.join(REPO, "scripts", "air-deploy.sh");
const SHORT_TMP = process.platform === "darwin" ? "/tmp" : os.tmpdir();

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "tester",
      GIT_AUTHOR_EMAIL: "tester@localhost",
      GIT_COMMITTER_NAME: "tester",
      GIT_COMMITTER_EMAIL: "tester@localhost",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeTempRepo(t: TestContext, tag: string): string {
  const dir = fs.mkdtempSync(path.join(SHORT_TMP, `evo-air-${tag}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-b", "main");
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-m", "초기 커밋");
  return dir;
}

function tmuxSocketFilesFor(prefix: string): string[] {
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  const dir = path.join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${uid}`);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith(prefix));
}

describe("eval:ops 자체 운영 시험지 (10종 불변식)", () => {
  it("dist/eval/ops-eval.js --json 실행 시 10종 모두 pass, 종료코드 0, 임시경로·tmux 소켓 정리를 보장한다", () => {
    const beforeSockets = new Set(tmuxSocketFilesFor("evo-eval-"));
    const res = spawnSync(process.execPath, [EVAL_SCRIPT, "--json"], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(res.status, 0, `stderr:\n${stripNodeWarnings(res.stderr)}\nstdout:\n${res.stdout}`);
    assert.equal(stripNodeWarnings(res.stderr).trim(), "", "불필요한 stderr 출력이 없어야 한다");

    const report = JSON.parse(res.stdout) as OpsEvalReport;
    assert.equal(report.ok, true);
    assert.equal(report.total, 10);
    assert.equal(report.passed, 10);
    assert.equal(report.failed, 0);
    assert.equal(report.tmpRootCleaned, true);
    assert.equal(fs.existsSync(report.tmpRoot), false, "임시 디렉터리가 남아 있으면 안 된다");
    assert.ok(report.durationMs >= 0 && report.durationMs < 120_000);

    const newSockets = tmuxSocketFilesFor("evo-eval-").filter((s) => !beforeSockets.has(s));
    assert.deepEqual(newSockets, [], `종료 후 tmux 소켓 파일이 남아 있으면 안 된다: ${newSockets.join(", ")}`);

    const ids = report.scenarios.map((s) => s.id);
    assert.deepEqual(ids, ["S01", "S02", "S03", "S04", "S05", "S06", "S07", "S08", "S09", "S10"]);
    for (const s of report.scenarios) {
      assert.equal(s.status, "pass", `${s.id}(${s.name}) 실패: ${s.error ?? ""}`);
      assert.ok(s.evidence.length > 0, `${s.id} 핵심 증거 누락`);
      assert.ok(s.durationMs >= 0);
    }
  });

  it("package.json에 eval:ops 스크립트가 정의돼 있고, 심볼릭 링크 경로 실행과 알 수 없는 옵션 거부가 정상 동작한다", (t) => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    assert.equal(pkg.scripts?.["eval:ops"], "npm run build && node dist/eval/ops-eval.js");

    const bad = spawnSync(process.execPath, [EVAL_SCRIPT, "--unknown-opt"], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(bad.status, 2);
    assert.match(stripNodeWarnings(bad.stderr), /알 수 없는 옵션/);

    // 심볼릭 링크로 진입해도 main 가드가 거짓 통과(빈 출력 0)하지 않고 실제 main을 실행한다
    const linkDir = fs.mkdtempSync(path.join(SHORT_TMP, "evo-eval-link-"));
    t.after(() => fs.rmSync(linkDir, { recursive: true, force: true }));
    const linkPath = path.join(linkDir, "ops-eval-link.js");
    fs.symlinkSync(EVAL_SCRIPT, linkPath);

    const helpViaLink = spawnSync(process.execPath, [linkPath, "--help"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(helpViaLink.status, 0);
    assert.match(helpViaLink.stdout, /사용법: node dist\/eval\/ops-eval\.js/);

    const badViaLink = spawnSync(process.execPath, [linkPath, "--unknown-opt"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(badViaLink.status, 2);
  });

  it("실행 중 SIGTERM을 받으면 종료코드 143으로 끝나고 임시 디렉터리·tmux 소켓·자식 데몬을 정리한다", async () => {
    const beforeTmp = new Set(fs.readdirSync(SHORT_TMP).filter((n) => n.startsWith("evo-eval-")));
    const child = spawn(process.execPath, [EVAL_SCRIPT], { cwd: REPO, stdio: ["ignore", "pipe", "pipe"] });
    assert.ok(child.pid);
    const pid = child.pid;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("exit", (code, signal) => resolve({ code, signal })),
    );

    // 임시 evo-eval-* 폴더가 생성되고 S04/S05 tmux 단계에 진입할 때까지 대기
    await waitFor(
      () => fs.readdirSync(SHORT_TMP).some((n) => n.startsWith("evo-eval-") && !beforeTmp.has(n)),
      10_000,
    );
    await new Promise((r) => setTimeout(r, 1_500));

    child.kill("SIGTERM");
    const res = await exited;
    assert.equal(res.code, 143, `SIGTERM 종료코드는 143이어야 함 (실제 code=${res.code}, signal=${res.signal})`);

    const leakedTmp = fs.readdirSync(SHORT_TMP).filter((n) => n.startsWith("evo-eval-") && !beforeTmp.has(n));
    assert.deepEqual(leakedTmp, [], `SIGTERM 후 임시 디렉터리 잔류: ${leakedTmp.join(", ")}`);
    const leakedSockets = tmuxSocketFilesFor(`evo-eval-${pid}-`).concat(tmuxSocketFilesFor(`evo-eval-s05-${pid}`));
    assert.deepEqual(leakedSockets, [], `SIGTERM 후 tmux 소켓 잔류: ${leakedSockets.join(", ")}`);
  });
});

describe("scripts/air-deploy.sh 구문·드라이런·실패 주입·원격 시뮬레이션 회귀", () => {
  it("실행 권한이 있고 bash -n 구문 검사를 통과하며 imsg-bridge 자동 기동 코드가 없다", () => {
    const mode = fs.statSync(DEPLOY_SCRIPT).mode;
    assert.ok((mode & 0o111) !== 0, "scripts/air-deploy.sh 실행 권한 필요");

    const syntax = spawnSync("bash", ["-n", DEPLOY_SCRIPT], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);

    const body = fs.readFileSync(DEPLOY_SCRIPT, "utf8");
    assert.doesNotMatch(body, /imsg-bridge-agent\.sh\s+install/, "imsg-bridge 자동 설치 호출 금지");
    assert.doesNotMatch(body, /launchctl\s+bootstrap[^\n]*imsg-bridge/, "imsg-bridge LaunchAgent 자동 bootstrap 금지");
  });

  it("--dry-run은 깨끗한 로컬 저장소에서 SSH 없이 배포 계획과 imsg-bridge 비자동기동 안내를 출력하고 종료코드 0을 반환한다", (t) => {
    const repo = makeTempRepo(t, "dry");
    const fakeBin = fs.mkdtempSync(path.join(SHORT_TMP, "evo-air-nobin-"));
    t.after(() => fs.rmSync(fakeBin, { recursive: true, force: true }));
    fs.writeFileSync(path.join(fakeBin, "ssh"), "#!/bin/sh\necho SHOULD_NOT_RUN_SSH >&2\nexit 99\n", { mode: 0o755 });
    fs.writeFileSync(path.join(fakeBin, "scp"), "#!/bin/sh\necho SHOULD_NOT_RUN_SCP >&2\nexit 99\n", { mode: 0o755 });

    const r = spawnSync("bash", [DEPLOY_SCRIPT, "--dry-run", "--host", "moomoo_admin", "--remote-dir", "~/evoroute-src", "--branch", "main"], {
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, EVOROUTE_DEPLOY_REPO: repo },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /SHOULD_NOT_RUN/);
    assert.match(r.stdout, /--dry-run/);
    assert.match(r.stdout, /git bundle create/);
    assert.match(r.stdout, /npm test/);
    assert.match(r.stdout, /npm run eval:ops/);
    assert.match(r.stdout, /scripts\/launchagent\.sh install/);
    assert.match(r.stdout, /scripts\/launchagent\.sh status/);
    assert.match(r.stdout, /\/api\/health/);
    assert.match(r.stdout, /자동으로 설치하거나 기동하지 않습니다/);
    assert.match(r.stdout, /scripts\/imsg-bridge-agent\.sh/);
    assert.match(r.stdout, /docs\/ops\/air-imsg-setup\.md/);

    const skip = spawnSync("bash", [DEPLOY_SCRIPT, "--dry-run", "--skip-tests"], {
      env: { ...process.env, EVOROUTE_DEPLOY_REPO: repo },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(skip.status, 0, skip.stderr);
    assert.match(skip.stdout, /건너뜀 \(--skip-tests\)/);
  });

  it("실패 주입: 미커밋 변경·없는 브랜치·보호 경로·콜론 호스트·위험 인자를 거부하고 scp/ssh 실패 시 원격 번들을 정리한다", (t) => {
    const dirtyRepo = makeTempRepo(t, "dirty");
    fs.writeFileSync(path.join(dirtyRepo, "untracked.txt"), "dirty\n");
    const dirtyRes = spawnSync("bash", [DEPLOY_SCRIPT, "--dry-run"], {
      env: { ...process.env, EVOROUTE_DEPLOY_REPO: dirtyRepo },
      encoding: "utf8",
    });
    assert.notEqual(dirtyRes.status, 0);
    assert.match(dirtyRes.stderr, /깨끗한 워킹 트리/);

    const cleanRepo = makeTempRepo(t, "clean");
    const badBranch = spawnSync("bash", [DEPLOY_SCRIPT, "--dry-run", "--branch", "no-such-branch"], {
      env: { ...process.env, EVOROUTE_DEPLOY_REPO: cleanRepo },
      encoding: "utf8",
    });
    assert.notEqual(badBranch.status, 0);
    assert.match(badBranch.stderr, /no-such-branch/);

    const badCases: string[][] = [
      ["--dry-run", "--host", "-oProxyCommand=id"],
      ["--dry-run", "--host", "air;id"],
      ["--dry-run", "--host", "a:b"],
      ["--dry-run", "--remote-dir", "~/evoroute-src;rm -rf /"],
      ["--dry-run", "--remote-dir", "~/../etc"],
      ["--dry-run", "--remote-dir", "~/./evoroute-src"],
      ["--dry-run", "--remote-dir", "~root/evoroute-src"],
      ["--dry-run", "--remote-dir", "~/Documents"],
      ["--dry-run", "--remote-dir", "~/Library"],
      ["--dry-run", "--remote-dir", "/tmp"],
      ["--dry-run", "--remote-dir", "/"],
      ["--dry-run", "--remote-dir", "~"],
      ["--dry-run", "--remote-dir", "relative/path"],
      ["--dry-run", "--unknown-flag"],
    ];
    for (const args of badCases) {
      const r = spawnSync("bash", [DEPLOY_SCRIPT, ...args], {
        env: { ...process.env, EVOROUTE_DEPLOY_REPO: cleanRepo },
        encoding: "utf8",
      });
      assert.equal(r.status, 2, `인자 ${args.join(" ")}은 종료코드 2로 거부돼야 함 (실제 ${r.status})`);
    }

    // scp 실패 시 로컬 임시 폴더 + 원격 번들 정리
    const fakeBin = fs.mkdtempSync(path.join(SHORT_TMP, "evo-air-fail-"));
    const tmpBase = fs.mkdtempSync(path.join(SHORT_TMP, "evo-air-tmp-"));
    const sshLog = path.join(fakeBin, "ssh.log");
    t.after(() => {
      fs.rmSync(fakeBin, { recursive: true, force: true });
      fs.rmSync(tmpBase, { recursive: true, force: true });
    });
    fs.writeFileSync(
      path.join(fakeBin, "ssh"),
      `#!/bin/sh\necho "$@" >> ${JSON.stringify(sshLog)}\ncase "$*" in\n  *"mktemp"*) echo "/tmp/evoroute-deploy.mock123"; exit 0 ;;\n  *) exit 0 ;;\nesac\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(fakeBin, "scp"), "#!/bin/sh\necho 'simulated scp failure' >&2\nexit 1\n", { mode: 0o755 });

    const failRes = spawnSync("bash", [DEPLOY_SCRIPT, "--host", "moomoo_admin"], {
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, TMPDIR: tmpBase, EVOROUTE_DEPLOY_REPO: cleanRepo },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(failRes.status, 0);
    assert.match(failRes.stderr, /simulated scp failure/);
    assert.deepEqual(fs.readdirSync(tmpBase), [], "실패 후에도 로컬 임시 번들 폴더가 trap으로 정리돼야 한다");
    assert.match(fs.readFileSync(sshLog, "utf8"), /rm -f -- \/tmp\/evoroute-deploy\.mock123/);

    // 원격 bash -s ssh가 255로 실패해도 REMOTE_OWNED=1이 유지되어 원격 번들 rm -f가 호출된다
    const sshLog2 = path.join(fakeBin, "ssh2.log");
    fs.writeFileSync(
      path.join(fakeBin, "ssh"),
      `#!/bin/sh\necho "$@" >> ${JSON.stringify(sshLog2)}\ncase "$*" in\n  *"mktemp"*) echo "/tmp/evoroute-deploy.mock255"; exit 0 ;;\n  *"bash -s"*) exit 255 ;;\n  *) exit 0 ;;\nesac\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(fakeBin, "scp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const ssh255 = spawnSync("bash", [DEPLOY_SCRIPT, "--host", "moomoo_admin"], {
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, TMPDIR: tmpBase, EVOROUTE_DEPLOY_REPO: cleanRepo },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(ssh255.status, 255);
    assert.match(fs.readFileSync(sshLog2, "utf8"), /rm -f -- \/tmp\/evoroute-deploy\.mock255/);
  });

  it("원격 시뮬레이션: 비-git 비-evoroute 폴더 교체 거부, Node <22.19 중단, nvm v22 숫자 정렬, stdin 미소비를 검증한다", (t) => {
    const simDir = fs.mkdtempSync(path.join(SHORT_TMP, "evo-air-sim-"));
    t.after(() => fs.rmSync(simDir, { recursive: true, force: true }));
    const repo = makeTempRepo(t, "simrepo");
    const remoteHome = path.join(simDir, "remote-home");
    const fakeBin = path.join(simDir, "bin");
    fs.mkdirSync(remoteHome, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });

    // 원격 ssh/scp를 로컬 실행으로 연결하는 시뮬레이터
    fs.writeFileSync(
      path.join(fakeBin, "scp"),
      `#!/bin/sh\nsrc="$2"\ndst="$3"\ndst="\${dst#*:}"\ncp -- "$src" "$dst"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(fakeBin, "ssh"),
      `#!/bin/sh\n# ssh -- <host> <cmd>\nshift 2\nHOME=${JSON.stringify(remoteHome)} /bin/bash -c "$1"\n`,
      { mode: 0o755 },
    );

    // 1) 비-git 일반 폴더(package.json 없음)는 거부되고 원본 파일이 보존된다
    const foreignDir = path.join(remoteHome, "other-project");
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(foreignDir, "keep.txt"), "important\n");
    const rForeign = spawnSync("bash", [DEPLOY_SCRIPT, "--host", "moomoo_admin", "--remote-dir", "~/other-project", "--skip-tests"], {
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, EVOROUTE_DEPLOY_REPO: repo },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(rForeign.status, 0);
    assert.match(rForeign.stderr, /evoroute 저장소/);
    assert.equal(fs.readFileSync(path.join(foreignDir, "keep.txt"), "utf8"), "important\n", "비-evoroute 폴더는 건드리지 않아야 함");

    // 2) 원격 Node 버전이 22.19 미만(v20.11.0)이면 경고 후 진행하지 않고 즉시 중단한다
    const oldBin = path.join(simDir, "old-node-bin");
    fs.mkdirSync(oldBin, { recursive: true });
    fs.writeFileSync(
      path.join(oldBin, "node"),
      `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v20.11.0"; exit 0; fi\nexit 1\n`,
      { mode: 0o755 },
    );
    const oldNodeEnv = {
      ...process.env,
      PATH: `${fakeBin}:${oldBin}:/usr/bin:/bin`,
      EVOROUTE_DEPLOY_REPO: repo,
    };
    const rOldNode = spawnSync("bash", [DEPLOY_SCRIPT, "--host", "moomoo_admin", "--remote-dir", "~/evoroute-oldnode", "--skip-tests"], {
      env: oldNodeEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.notEqual(rOldNode.status, 0);
    assert.match(rOldNode.stderr, /Node >= 22\.19/);

    // 3) ~/.nvm v22.9.0 vs v22.23.0 중 사전순이 아닌 숫자 정렬로 v22.23.0을 고르고,
    //    stdin을 읽는 자식이 있어도 status·health 단계까지 끝까지 실행된다
    const nvmV9 = path.join(remoteHome, ".nvm", "versions", "node", "v22.9.0", "bin");
    const nvmV23 = path.join(remoteHome, ".nvm", "versions", "node", "v22.23.0", "bin");
    fs.mkdirSync(nvmV9, { recursive: true });
    fs.mkdirSync(nvmV23, { recursive: true });
    fs.writeFileSync(path.join(nvmV9, "node"), `#!/bin/sh\necho "WRONG_V22_9" >&2\nexit 1\n`, { mode: 0o755 });
    fs.symlinkSync(process.execPath, path.join(nvmV23, "node"));
    fs.writeFileSync(path.join(nvmV23, "npm"), `#!/bin/sh\ncat >/dev/null\nexit 0\n`, { mode: 0o755 });

    // repo에 stdin을 소비하는 stub launchagent.sh 추가
    fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "scripts", "launchagent.sh"),
      `#!/bin/sh\ncat >/dev/null\necho "STUB_LAUNCHAGENT_$1"\n`,
      { mode: 0o755 },
    );
    git(repo, "add", "scripts/launchagent.sh");
    git(repo, "commit", "-m", "stub launchagent");

    const stubCurlBin = path.join(simDir, "curl-bin");
    fs.mkdirSync(stubCurlBin, { recursive: true });
    fs.writeFileSync(path.join(stubCurlBin, "curl"), `#!/bin/sh\necho '{"ok":true}'\n`, { mode: 0o755 });

    const rSim = spawnSync("bash", [DEPLOY_SCRIPT, "--host", "moomoo_admin", "--remote-dir", "~/evoroute-sim", "--skip-tests"], {
      env: { ...process.env, PATH: `${fakeBin}:${stubCurlBin}:/usr/bin:/bin`, EVOROUTE_DEPLOY_REPO: repo },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(rSim.status, 0, `stderr:\n${rSim.stderr}\nstdout:\n${rSim.stdout}`);
    assert.doesNotMatch(rSim.stderr, /WRONG_V22_9/);
    assert.match(rSim.stdout, /STUB_LAUNCHAGENT_install/);
    assert.match(rSim.stdout, /STUB_LAUNCHAGENT_status/);
    assert.match(rSim.stdout, /헬스체크 통과/);
    assert.match(rSim.stdout, /배포 완료/);
  });
});
