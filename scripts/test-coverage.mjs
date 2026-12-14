#!/usr/bin/env node
// 테스트 커버리지 기준선 보고(의존성 없이 Node 내장 `--experimental-test-coverage`만 쓴다).
//
// 사용법
//   npm run test:coverage                     빌드 → 전체 테스트 → 보고(보고 전용, 종료 코드는 테스트 결과)
//   npm run test:coverage -- --check          하한 파일(scripts/coverage-thresholds.json)과 비교해 미달이면 종료 코드 1
//   npm run test:coverage -- --no-build       빌드를 건너뛴다(CI에서 빌드 단계를 따로 둘 때)
//   npm run test:coverage -- --with-children  자식 프로세스 계측을 섞은 참고 수치(하한 비교 안 함)
//   npm run test:coverage -- dist/test/routing.test.js   일부 테스트만(하한 비교 안 함)
//
// 분모와 범위
// - 주 분모: 컴파일된 `dist/src/**/*.js` 중 테스트 프로세스가 실제로 불러온 파일. 소스맵으로 .ts에 되돌리지 않는다
//   (`--enable-source-maps`를 켜면 경로가 src/*.ts로 바뀌지만 include glob은 매핑 전 경로에 걸려 집계가 비어 버린다).
// - 기본 비율은 "테스트 프로세스 안" 계측만 센다. Node 테스트 러너는 NODE_V8_COVERAGE를 테스트 프로세스에 넘기고,
//   그 환경을 물려받은 손자 프로세스(CLI·데몬 spawn, tmux 창 안의 `cli.js exec`)의 계측까지 합친다. 그래서 기본
//   모드는 테스트 프로세스가 시작한 뒤 NODE_V8_COVERAGE를 지워(`--import data:` 한 줄) 손자에게 넘기지 않는다.
//   `--with-children`은 이 제거를 하지 않은 Node 기본 동작이며, SIGKILL로 끝난 자식의 몫이 빠지는 등 실행마다
//   달라질 수 있어 참고 수치로만 보고한다.
// - 따로 보고(분모에 넣지 않음):
//   1) 미적재 인벤토리: dist/src의 JS 중 어떤 테스트도 불러오지 않아 Node 리포트에 아예 없는 파일(물리 줄 수와,
//      그 줄을 0%로 넣은 추정 줄 비율).
//   2) 브라우저 원본 `src/web/**`: 빌드하지 않고 서빙하는 파일. test/live.test.ts가 원본을 직접 불러오는 몫만
//      계측되며 나머지는 미계측으로 나열한다.
//   3) 직접 테스트하지 않은 소스: test/*.ts 어느 것도 직접 import하지 않는 src/**/*.ts(간접 커버리지 값과 함께).
// - 하한은 기본 모드의 전체 테스트(`dist/test/*.test.js`) 실행에만 비교한다.
//
// 산출물: coverage/lcov.info(Node lcov 리포터), coverage/summary.json, GITHUB_STEP_SUMMARY가 있으면 그 파일에 마크다운.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "coverage");
const LCOV = path.join(OUT_DIR, "lcov.info");
const SUMMARY_JSON = path.join(OUT_DIR, "summary.json");
const THRESHOLDS = path.join(ROOT, "scripts", "coverage-thresholds.json");
const DEFAULT_TESTS = ["dist/test/*.test.js"];
const MAIN_INCLUDE = "dist/src/**/*.js";
const WEB_INCLUDE = "src/web/**/*.js";
const STRIP_CHILD_COVERAGE = "--import=data:text/javascript,delete process.env.NODE_V8_COVERAGE";

function parseArgs(argv) {
  const opts = { check: false, build: true, withChildren: false, tests: [] };
  for (const a of argv) {
    if (a === "--check") opts.check = true;
    else if (a === "--no-build") opts.build = false;
    else if (a === "--with-children") opts.withChildren = true;
    else if (a === "-h" || a === "--help") {
      console.log("usage: node scripts/test-coverage.mjs [--check] [--no-build] [--with-children] [test files...]");
      process.exit(0);
    } else if (a.startsWith("-")) {
      console.error(`알 수 없는 옵션: ${a}`);
      process.exit(2);
    } else opts.tests.push(a);
  }
  return opts;
}

function walk(dir, pred) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs
    .readdirSync(abs, { recursive: true })
    .map((p) => path.join(dir, String(p)).split(path.sep).join("/"))
    .filter((p) => pred(p) && fs.statSync(path.join(ROOT, p)).isFile())
    .sort();
}

function physicalLines(rel) {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

// Node lcov 리포터 출력: SF/FNF/FNH/BRF/BRH/LF/LH만 읽는다.
function parseLcov(text) {
  const files = new Map();
  let cur = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      const p = line.slice(3);
      const rel = (path.isAbsolute(p) ? path.relative(ROOT, p) : p).split(path.sep).join("/");
      cur = { file: rel, lines: [0, 0], functions: [0, 0], branches: [0, 0] };
    } else if (cur && line === "end_of_record") {
      files.set(cur.file, cur);
      cur = null;
    } else if (cur) {
      const [k, v] = line.split(":");
      const n = Number(v);
      if (k === "LF") cur.lines[1] = n;
      else if (k === "LH") cur.lines[0] = n;
      else if (k === "FNF") cur.functions[1] = n;
      else if (k === "FNH") cur.functions[0] = n;
      else if (k === "BRF") cur.branches[1] = n;
      else if (k === "BRH") cur.branches[0] = n;
    }
  }
  return files;
}

const pct = ([hit, total]) => (total === 0 ? 100 : (hit / total) * 100);
const fmt = (n) => n.toFixed(2);

function totals(entries) {
  const t = { lines: [0, 0], functions: [0, 0], branches: [0, 0] };
  for (const e of entries) for (const k of Object.keys(t)) {
    t[k][0] += e[k][0];
    t[k][1] += e[k][1];
  }
  return t;
}

function ratios(t) {
  return { lines: pct(t.lines), functions: pct(t.functions), branches: pct(t.branches) };
}

function directImports() {
  const seen = new Set();
  for (const t of walk("test", (p) => p.endsWith(".ts"))) {
    const text = fs.readFileSync(path.join(ROOT, t), "utf8");
    for (const m of text.matchAll(/["'](\.\.\/src\/[^"']+)["']/g)) {
      const rel = path.posix.normalize(path.posix.join("test", m[1]));
      seen.add(rel.replace(/\.js$/, ".ts"));
    }
  }
  return seen;
}

function loadThresholds() {
  if (!fs.existsSync(THRESHOLDS)) return null;
  return JSON.parse(fs.readFileSync(THRESHOLDS, "utf8"));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fullRun = opts.tests.length === 0;
  const tests = fullRun ? DEFAULT_TESTS : opts.tests;

  if (opts.build) {
    const b = spawnSync("npm", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
    if (b.status !== 0) process.exit(b.status ?? 1);
  }

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const nodeArgs = [
    "--test",
    "--test-concurrency=1",
    "--experimental-test-coverage",
    `--test-coverage-include=${MAIN_INCLUDE}`,
    `--test-coverage-include=${WEB_INCLUDE}`,
    ...(opts.withChildren ? [] : [STRIP_CHILD_COVERAGE]),
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=lcov",
    `--test-reporter-destination=${path.relative(ROOT, LCOV)}`,
    ...tests,
  ];
  const started = Date.now();
  const run = spawnSync(process.execPath, nodeArgs, { cwd: ROOT, stdio: "inherit" });
  const testsPassed = run.status === 0;
  const seconds = Math.round((Date.now() - started) / 1000);

  if (!fs.existsSync(LCOV)) {
    console.error("커버리지: lcov 출력이 없습니다(테스트 러너가 커버리지를 쓰지 못함).");
    process.exit(run.status || 1);
  }
  const files = parseLcov(fs.readFileSync(LCOV, "utf8"));
  const main = [...files.values()].filter((f) => f.file.startsWith("dist/src/"));
  const web = [...files.values()].filter((f) => f.file.startsWith("src/web/"));
  const mainTotals = totals(main);
  const mainRatios = ratios(mainTotals);

  // 1) 미적재 인벤토리
  const allDist = walk("dist/src", (p) => p.endsWith(".js"));
  const unloaded = allDist.filter((p) => !files.has(p)).map((p) => ({ file: p, lines: physicalLines(p) }));
  const unloadedLines = unloaded.reduce((s, u) => s + u.lines, 0);
  const estLines = pct([mainTotals.lines[0], mainTotals.lines[1] + unloadedLines]);

  // 2) 브라우저 원본
  const webAll = walk("src/web", (p) => p.endsWith(".js"));
  const webReport = webAll.map((p) => {
    const f = files.get(p);
    return f ? { file: p, measured: true, ...ratios(f) } : { file: p, measured: false, lines: physicalLines(p) };
  });

  // 3) 직접 import되지 않는 소스
  const imported = directImports();
  const notDirect = walk("src", (p) => p.endsWith(".ts") && !p.endsWith(".d.ts"))
    .filter((p) => !imported.has(p))
    .map((p) => {
      const js = `dist/${p.replace(/\.ts$/, ".js")}`;
      const f = files.get(js);
      return { file: p, loaded: Boolean(f), lines: f ? pct(f.lines) : 0 };
    });

  const thresholds = loadThresholds();
  const core = (thresholds?.core ?? []).map((p) => {
    const js = `dist/${p.replace(/\.ts$/, ".js")}`;
    const f = files.get(js);
    return { file: p, loaded: Boolean(f), ...(f ? ratios(f) : { lines: 0, functions: 0, branches: 0 }) };
  });

  // 하한 비교: 기본 모드의 전체 실행에서만
  const comparable = fullRun && !opts.withChildren;
  const failures = [];
  if (thresholds?.minimum && comparable) {
    for (const k of ["lines", "functions", "branches"]) {
      const min = thresholds.minimum?.[k];
      if (typeof min === "number" && mainRatios[k] < min) failures.push(`${k} ${fmt(mainRatios[k])}% < 하한 ${min}%`);
    }
  }

  const mode = opts.withChildren ? "with-children(참고)" : "in-process(기본)";
  const out = [];
  out.push("");
  out.push(`== 커버리지 요약 · ${mode} · Node ${process.version} · ${seconds}s · 테스트 ${testsPassed ? "통과" : `실패(exit ${run.status})`} ==`);
  out.push(`주 분모 dist/src 적재 파일 ${main.length}/${allDist.length}개`);
  out.push(`  줄    ${fmt(mainRatios.lines)}%  (${mainTotals.lines[0]}/${mainTotals.lines[1]})`);
  out.push(`  함수  ${fmt(mainRatios.functions)}%  (${mainTotals.functions[0]}/${mainTotals.functions[1]})`);
  out.push(`  분기  ${fmt(mainRatios.branches)}%  (${mainTotals.branches[0]}/${mainTotals.branches[1]})`);
  if (thresholds?.targets) {
    const t = thresholds.targets.global;
    out.push(`  목표 대비: 줄 ${fmt(mainRatios.lines - t.lines)}%p · 함수 ${fmt(mainRatios.functions - t.functions)}%p · 분기 ${fmt(mainRatios.branches - t.branches)}%p (목표 ${t.lines}/${t.functions}/${t.branches})`);
  }
  out.push(`미적재 dist/src 파일 ${unloaded.length}개 · 물리 ${unloadedLines}줄 → 0%로 넣은 추정 줄 비율 ${fmt(estLines)}%`);
  for (const u of unloaded) out.push(`  - ${u.file} (${u.lines}줄)`);
  out.push(`브라우저 원본 src/web (분모 밖): 계측 ${webReport.filter((w) => w.measured).length}/${webReport.length}개`);
  for (const w of webReport) out.push(w.measured ? `  - ${w.file} 줄 ${fmt(w.lines)}% · 함수 ${fmt(w.functions)}% · 분기 ${fmt(w.branches)}%` : `  - ${w.file} 미계측 (${w.lines}줄)`);
  out.push(`테스트가 직접 import하지 않는 src/**/*.ts ${notDirect.length}개 (간접 줄 비율)`);
  for (const n of notDirect) out.push(`  - ${n.file} ${n.loaded ? `${fmt(n.lines)}%` : "미적재"}`);
  if (core.length) {
    const ct = thresholds.targets?.core;
    out.push(`핵심 모듈${ct ? ` (목표 줄 ${ct.lines}% · 분기 ${ct.branches}%)` : ""}`);
    for (const c of core) out.push(`  - ${c.file} ${c.loaded ? `줄 ${fmt(c.lines)}% · 함수 ${fmt(c.functions)}% · 분기 ${fmt(c.branches)}%` : "미적재"}`);
  }
  if (!thresholds?.minimum) out.push("하한 없음: 보고 전용");
  else if (!comparable) out.push("하한 비교 안 함(일부 테스트 실행이거나 --with-children)");
  else {
    const m = thresholds.minimum;
    out.push(`하한(줄 ${m.lines} · 함수 ${m.functions} · 분기 ${m.branches}): ${failures.length ? `미달 — ${failures.join(", ")}` : "충족"}${opts.check ? "" : " (보고 전용, --check로 종료 코드 반영)"}`);
  }
  console.log(out.join("\n"));

  const summary = {
    mode: opts.withChildren ? "with-children" : "in-process",
    node: process.version,
    tests: tests,
    testsPassed,
    seconds,
    main: { files: main.length, distFiles: allDist.length, ...mainRatios, counts: mainTotals },
    unloaded: { files: unloaded, lines: unloadedLines, estimatedLinePct: estLines },
    web: webReport,
    notDirectlyImported: notDirect,
    core,
    thresholds: thresholds?.minimum ?? null,
    compared: Boolean(thresholds?.minimum && comparable),
    failures,
    perFile: main.map((f) => ({ file: f.file, ...ratios(f) })),
  };
  fs.writeFileSync(SUMMARY_JSON, JSON.stringify(summary, null, 2) + "\n");

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      `### 커버리지 (${mode}, Node ${process.version})`,
      "",
      "| 지표 | 값 | 하한 |",
      "| --- | --- | --- |",
      ...["lines", "functions", "branches"].map((k) => `| ${k} | ${fmt(mainRatios[k])}% | ${thresholds?.minimum?.[k] ?? "-"} |`),
      "",
      `dist/src 적재 ${main.length}/${allDist.length}개 · 미적재 ${unloaded.length}개(추정 줄 ${fmt(estLines)}%) · 테스트 ${testsPassed ? "통과" : "실패"} · 하한 ${failures.length ? "미달" : "충족"}`,
      "",
    ];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md.join("\n"));
  }

  if (!testsPassed) process.exit(run.status || 1);
  if (opts.check && failures.length) process.exit(1);
}

main();
