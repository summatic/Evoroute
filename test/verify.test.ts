import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { runChecks, verifySignature } from "../src/engine/verify.js";
import { agentFailureSignature } from "../src/runner/runner.js";
import { digestOf, failedTestNames, FailureCollector, failureSignature } from "../src/signature.js";
import type { JsonSchema } from "../src/workflow/types.js";

function alive(marker: string): boolean {
  return spawnSync("pgrep", ["-f", marker]).status === 0;
}

describe("리뷰 1라운드 회귀 (command 검증)", () => {
  let dir: string;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-verify-"));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("6: 셸이 0으로 끝나도 출력을 쥔 하위 프로세스 때문에 시간이 넘으면 실패, 재실행도 실패로 보고, 하위 프로세스는 그룹째 죽인다", async () => {
    const marker = `evoroute-orphan-${process.pid}-${Date.now()}`;
    const run = `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{},30000)" ${marker} & echo started`;
    const t0 = Date.now();
    const [r] = await runChecks([{ type: "command", run, timeout_minutes: 0.01 }], { output: "", workspace: dir });
    assert.ok(r);
    assert.equal(r.verdict, "fail");
    assert.equal(r.reruns, 1, "시간 초과도 실패라 1회 다시 돈다");
    assert.match(r.evidence, /^exit=\d+ \(시간 초과\)\nstarted/);
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(alive(marker), false, "남은 하위 프로세스가 없다");
  });

  it("6: 정상 종료 뒤 남은 하위 프로세스도 정리한다", async () => {
    const marker = `evoroute-leftover-${process.pid}-${Date.now()}`;
    const run = `${JSON.stringify(process.execPath)} -e "setTimeout(()=>{},30000)" ${marker} >/dev/null 2>&1 & echo ok`;
    const [r] = await runChecks([{ type: "command", run, timeout_minutes: 1 }], { output: "", workspace: dir });
    assert.equal(r?.verdict, "pass");
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(alive(marker), false);
  });

  it("10: 프로세스를 시작하지 못하면 error로 기록하고 멈추지 않는다", async () => {
    const [r] = await runChecks([{ type: "command", run: "echo a\u0000b", timeout_minutes: 1 }], { output: "", workspace: dir });
    assert.equal(r?.verdict, "error");
    assert.match(String(r?.evidence), /^시작 실패: /);
    const [missing] = await runChecks([{ type: "command", run: "true", timeout_minutes: 1 }], { output: "", workspace: path.join(dir, "없는-폴더") });
    assert.equal(missing?.verdict, "error");
  });
});

describe("리뷰 1라운드 회귀 (실패 시그니처, R-10)", () => {
  const head = `TAP version 13\n# 준비 ${"x".repeat(250)}\nok 1 - 통과한 것\n`;

  it("7: 같은 TAP 실패는 순서가 달라도 같은 시그니처", () => {
    const a = `${head}not ok 2 - 로그인 # time=12.3ms\nnot ok 3 - 결제\n1..3\n`;
    const b = `${head}not ok 2 - 결제 # time=99ms\nnot ok 3 - 로그인\n1..3\n`;
    assert.deepEqual(failedTestNames(a), ["결제", "로그인"]);
    assert.equal(failureSignature("verify", a), failureSignature("verify", b));
  });

  it("7: 앞 200자가 같아도 실패한 테스트가 다르면 다른 시그니처", () => {
    const a = `${head}not ok 2 - 로그인\n`;
    const b = `${head}not ok 2 - 결제\n`;
    assert.equal(a.slice(0, 200), b.slice(0, 200));
    assert.notEqual(failureSignature("verify", a), failureSignature("verify", b));
  });

  it("7: node:test 리포터 출력(✖ 이름 (시간))도 테스트 이름 집합으로 묶는다", () => {
    const a = "▶ 묶음\n  ✖ 첫째 (12.5ms)\n  ✔ 둘째 (1ms)\n✖ failing tests:\n\n✖ 첫째 (12.5ms)\n";
    const b = "✖ 첫째 (99ms)\n";
    assert.deepEqual(failedTestNames(a), ["첫째"]);
    assert.equal(failureSignature("verify", a), failureSignature("verify", b));
  });

  it("7: 리포터가 아니면 시각·경로·숫자·주소를 가린 오류 행을 정렬해 쓴다", () => {
    const a = "2026-12-06T10:00:01Z Error: connect ECONNREFUSED 127.0.0.1:5432 at /tmp/a/b.js:10\nwarn: retry 1\nTypeError: x is undefined at 0x7ffe12";
    const b = "TypeError: x is undefined at 0x1a2b3c\n2026-12-07T23:59:59.123Z Error: connect ECONNREFUSED 10.0.0.9:6543 at /var/x/y.js:77\nwarn: retry 2";
    const c = "2026-12-06T10:00:01Z Error: permission denied at /tmp/a/b.js:10";
    assert.equal(failureSignature("exit_nonzero", a), failureSignature("exit_nonzero", b));
    assert.notEqual(failureSignature("exit_nonzero", a), failureSignature("exit_nonzero", c));
  });

  it("D: 실패 행 뒤에 80KB 로그가 이어져도 앞의 실패 테스트 이름이 시그니처에 남는다(명령 출력 스트림 전체)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-sig-"));
    try {
      const cmd = (name: string) =>
        `${JSON.stringify(process.execPath)} -e 'console.log("TAP version 13\\nnot ok 1 - ${name}"); for (let i = 0; i < 2000; i++) console.log("log line " + "x".repeat(40)); process.exit(1)'`;
      const [a] = await runChecks([{ type: "command", run: cmd("로그인"), timeout_minutes: 1 }], { output: "", workspace: dir });
      const [b] = await runChecks([{ type: "command", run: cmd("결제"), timeout_minutes: 1 }], { output: "", workspace: dir });
      const [a2] = await runChecks([{ type: "command", run: cmd("로그인"), timeout_minutes: 1 }], { output: "", workspace: dir });
      assert.equal(a?.verdict, "fail");
      assert.ok(!String(a?.evidence).includes("not ok"), "증거(끝부분)에는 실패 행이 없다");
      // 같은 명령 문자열로 비교하려고 criterion을 맞춘다
      const sig = (r: Parameters<typeof verifySignature>[0] | undefined) => verifySignature({ ...r!, criterion: "npm test" });
      assert.notEqual(sig(a), sig(b));
      assert.equal(sig(a), sig(a2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("D: 공통 이름이 많은 보고서에서 마지막 실패만 달라도 다른 시그니처(자르지 않은 전체 집합)", () => {
    const common = Array.from({ length: 400 }, (_, i) => `not ok ${i + 1} - 공통 모듈 ${"긴이름".repeat(5)} ${String(i).padStart(4, "0")}`).join("\n");
    const a = `${common}\nnot ok 999 - 마지막 A\n`;
    const b = `${common}\nnot ok 999 - 마지막 B\n`;
    assert.ok(a.length > 8_000);
    assert.equal(failedTestNames(a).length, 401);
    assert.notEqual(failureSignature("verify", a), failureSignature("verify", b));
    assert.equal(digestOf(a), new FailureCollector().push(a.slice(0, 5000)).push(a.slice(5000)).digest(), "조각으로 받아도 같다");
  });

  it("D 3라운드: stdout 실패 행이 조각으로 오는 사이 stderr 행이 끼어도 스트림별로 조립해 이름을 섞지 않는다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-sig3-"));
    try {
      // stdout에 'not ok 1 - <이름 앞>'을 줄바꿈 없이 쓰고, stderr 진단 한 줄, 그다음 stdout에 '<이름 뒤>\n'
      const script = (head: string, tail: string) =>
        `process.stdout.write("not ok 1 - ${head}"); setTimeout(() => { process.stderr.write("진단: 공통 설정 경고\\n"); setTimeout(() => { process.stdout.write("${tail}\\n"); process.exitCode = 1; }, 100); }, 100);`;
      const cmd = (head: string, tail: string) => `${JSON.stringify(process.execPath)} -e '${script(head, tail)}'`;
      const run = async (head: string, tail: string) => {
        const [r] = await runChecks([{ type: "command", run: cmd(head, tail), timeout_minutes: 1 }], { output: "", workspace: dir });
        assert.equal(r?.verdict, "fail");
        return verifySignature({ ...r!, criterion: "npm test" });
      };
      // 한 decoder로 섞으면 'not ok 1 - 진단: 공통 설정 경고'가 한 줄이 되어 둘 다 진단을 실패 이름으로 읽었다
      const parser = await run("", "parser");
      const runner = await run("", "runner");
      assert.notEqual(parser, runner, "실패한 테스트 이름이 다르면 다른 시그니처");
      assert.equal(parser, await run("", "parser"), "같은 실패는 같은 시그니처");
      const out = new FailureCollector().push("not ok 1 - ");
      const err = new FailureCollector().push("진단: 공통 설정 경고\n");
      out.push("parser\n");
      assert.deepEqual(FailureCollector.merge(out, err).failedTests(), ["parser"]);
      assert.deepEqual(new FailureCollector().push("not ok 1 - 진단: 공통 설정 경고\nparser\n").failedTests(), ["진단: 공통 설정 경고"], "섞이면 생기던 오판");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("A 3라운드: 명령은 시작 기록(onStart)이 끝난 뒤에야 돌고, 기록이 실패하면 돌지 않고 그룹을 정리한다", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-gate-"));
    try {
      const seen: string[] = [];
      const [ok] = await runChecks([{ type: "command", run: "echo ran >> log.txt", timeout_minutes: 1 }], { output: "", workspace: dir }, {
        onStart: () => seen.push(fs.existsSync(path.join(dir, "log.txt")) ? "after" : "before"),
      });
      assert.equal(ok?.verdict, "pass");
      assert.deepEqual(seen, ["before"], "기록 시점에는 명령이 아직 돌지 않았다");
      // 기록 직후 잠깐 기다려도 명령은 게이트 앞에 서 있다
      let pgid = 0;
      const [bad] = await runChecks([{ type: "command", run: "echo ran > bad.txt", timeout_minutes: 1 }], { output: "", workspace: dir }, {
        onStart: (g) => {
          pgid = g;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
          throw new Error("DB 잠김");
        },
      });
      assert.equal(bad?.verdict, "error");
      assert.match(String(bad?.evidence), /시작 기록 실패: DB 잠김/);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(fs.existsSync(path.join(dir, "bad.txt")), false, "기록에 실패한 명령은 돌지 않았다");
      assert.equal(spawnSync("pgrep", ["-g", String(pgid)]).status, 1, "그룹에 남은 프로세스가 없다");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("D와 같은 종류(Runner): 에이전트 실패 시그니처는 잘린 errorText가 아니라 stderr 파일 전체로 만든다", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-agentsig-"));
    try {
      const filler = Array.from({ length: 2000 }, (_, i) => `trace line ${i} ${"x".repeat(30)}`).join("\n");
      const write = (name: string, first: string) => {
        const f = path.join(dir, name);
        fs.writeFileSync(f, `Error: ${first}\n${filler}\n`);
        return f;
      };
      const a = write("a.err", "permission denied");
      const b = write("b.err", "connection refused");
      const tail = (f: string, n: number) => fs.readFileSync(f, "utf8").slice(-n);
      const sig = (f: string, n: number) => agentFailureSignature("exit_nonzero", f, tail(f, 64 * 1024), tail(f, n), "exit=1");
      assert.notEqual(sig(a, 2000), sig(b, 2000), "80KB 앞의 첫 오류가 다르면 다르다");
      assert.equal(sig(a, 2000), sig(a, 1500), "어댑터가 자른 위치가 달라도 같다");
      // stderr가 비었고 CLI가 오류를 JSON 등으로 밝히면 그 텍스트를 쓴다
      const empty = path.join(dir, "empty.err");
      fs.writeFileSync(empty, "");
      assert.notEqual(
        agentFailureSignature("agent_error", empty, "", "Error: quota", "exit=0"),
        agentFailureSignature("agent_error", empty, "", "Error: auth", "exit=0"),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const SHORT_TMP = process.platform === "darwin" ? "/tmp" : os.tmpdir();

describe("output_schema 검증기", () => {
  const smsSchema: JsonSchema = {
    type: "object",
    required: ["need_reply", "category", "urgency", "summary", "draft_reply"],
    additionalProperties: false,
    properties: {
      need_reply: { type: "boolean" },
      category: { type: "string", enum: ["personal", "work", "ad", "notice", "other"] },
      urgency: { type: "string", enum: ["high", "normal", "low"] },
      summary: { type: "string", minLength: 1, maxLength: 200 },
      draft_reply: { type: "string" },
    },
  };

  it("정상 JSON(원문·코드 울타리·뒤쪽 JSON)과 핵심 키워드 전체를 통과한다", async () => {
    const complexSchema: JsonSchema = {
      type: "object",
      required: ["version", "code", "score", "note", "tags", "meta"],
      additionalProperties: false,
      properties: {
        version: { const: 2 },
        code: { type: "string", minLength: 3, maxLength: 10, pattern: "^[A-Z]{2}-[0-9]+$" },
        score: { type: "integer", minimum: 0, maximum: 100 },
        ratio: { type: "number", minimum: 0, maximum: 1 },
        note: { type: ["string", "null"] },
        tags: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          items: { type: "string", enum: ["alpha", "beta", "gamma"] },
        },
        meta: {
          type: "object",
          required: ["ok"],
          additionalProperties: false,
          properties: { ok: { type: "boolean" } },
        },
      },
    };
    const valid = JSON.stringify({
      version: 2,
      code: "AB-42",
      score: 95,
      ratio: 0.75,
      note: null,
      tags: ["alpha", "beta"],
      meta: { ok: true },
    });

    for (const out of [valid, `설명입니다.\n\`\`\`json\n${valid}\n\`\`\`\n끝`, `최종 응답: ${valid}`]) {
      const [r] = await runChecks([{ type: "output_schema", schema: complexSchema }], { output: out, workspace: SHORT_TMP });
      assert.equal(r?.verdict, "pass", r?.evidence);
      assert.equal(r?.sigDigest, "");
    }

    const smsOk = JSON.stringify({
      need_reply: true,
      category: "work",
      urgency: "high",
      summary: "3시 회의 장소 확인 요청",
      draft_reply: "확인했습니다. 회의실 B에서 뵙겠습니다.",
    });
    const [smsRes] = await runChecks([{ type: "output_schema", schema: smsSchema }], { output: smsOk, workspace: SHORT_TMP });
    assert.equal(smsRes?.verdict, "pass");
  });

  it("타입·required·enum·const·범위·길이·pattern·배열·중첩·additionalProperties 위반을 경로와 함께 거부한다", async () => {
    const schema: JsonSchema = {
      type: "object",
      required: ["id", "kind", "fixed", "count", "items", "nested"],
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 4, maxLength: 8, pattern: "^[a-z]+$" },
        kind: { type: "string", enum: ["a", "b"] },
        fixed: { const: "v1" },
        count: { type: "integer", minimum: 1, maximum: 5 },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: {
            type: "object",
            required: ["score"],
            properties: { score: { type: "number", minimum: 0, maximum: 10 } },
          },
        },
        nested: { type: ["object", "null"], required: ["flag"], properties: { flag: { type: "boolean" } } },
      },
    };

    const bad = JSON.stringify({
      id: "12",
      kind: "z",
      fixed: "v2",
      count: 1.5,
      items: [{ score: 11 }, {}, { score: -1 }],
      nested: { flag: "yes" },
      extra: true,
    });
    const [r] = await runChecks([{ type: "output_schema", schema }], { output: bad, workspace: SHORT_TMP });
    assert.equal(r?.verdict, "fail");
    assert.match(String(r?.evidence), /\$\.id:.*최소 4자/);
    assert.match(String(r?.evidence), /\$\.id:.*패턴/);
    assert.match(String(r?.evidence), /\$\.kind:.*허용된 값/);
    assert.match(String(r?.evidence), /\$\.fixed:.*일치해야/);
    assert.match(String(r?.evidence), /\$\.count:.*integer/);
    assert.match(String(r?.evidence), /\$\.items:.*최대 2개/);
    assert.match(String(r?.evidence), /\$\.items\[0\]\.score:.*10 이하/);
    assert.match(String(r?.evidence), /\$\.items\[1\]\.score:.*필수 필드/);
    assert.match(String(r?.evidence), /\$\.items\[2\]\.score:.*0 이상/);
    assert.match(String(r?.evidence), /\$\.nested\.flag:.*boolean/);
    assert.match(String(r?.evidence), /\$\.extra:.*허용되지 않은 추가 필드/);
    assert.match(String(r?.sigDigest), /^[0-9a-f]{64}$/);
  });

  it("비-JSON 출력은 fail과 결정적 sigDigest를 반환한다", async () => {
    const [a] = await runChecks([{ type: "output_schema", schema: smsSchema }], { output: "일반 텍스트 응답입니다", workspace: SHORT_TMP });
    const [b] = await runChecks([{ type: "output_schema", schema: smsSchema }], { output: "{broken json", workspace: SHORT_TMP });
    assert.equal(a?.verdict, "fail");
    assert.equal(b?.verdict, "fail");
    assert.match(String(a?.evidence), /유효한 JSON이 아닙니다/);
    assert.equal(a?.sigDigest, b?.sigDigest);
    assert.equal(verifySignature(a!), verifySignature(b!));
  });

  it("같은 경로·규칙 위반은 키 순서나 잘못된 값이 달라도 동일한 sigDigest를 만들고, 다른 위반은 구분한다", async () => {
    const bad1 = JSON.stringify({
      need_reply: "yes",
      category: "spam",
      urgency: "normal",
      summary: "요약",
      draft_reply: "",
    });
    const bad2 = JSON.stringify({
      draft_reply: "다른 답장",
      summary: "다른 요약",
      urgency: "low",
      category: "invalid_cat",
      need_reply: 123,
    });
    const badOther = JSON.stringify({
      need_reply: true,
      category: "work",
      urgency: "urgent",
      summary: "요약",
      draft_reply: "",
    });

    const [r1] = await runChecks([{ type: "output_schema", schema: smsSchema }], { output: bad1, workspace: SHORT_TMP });
    const [r2] = await runChecks([{ type: "output_schema", schema: smsSchema }], { output: bad2, workspace: SHORT_TMP });
    const [r3] = await runChecks([{ type: "output_schema", schema: smsSchema }], { output: badOther, workspace: SHORT_TMP });
    assert.equal(r1?.verdict, "fail");
    assert.equal(r2?.verdict, "fail");
    assert.equal(r3?.verdict, "fail");
    assert.equal(r1?.sigDigest, r2?.sigDigest, "같은 위반 경로·규칙이면 같은 sigDigest");
    assert.equal(verifySignature(r1!), verifySignature(r2!));
    assert.notEqual(r1?.sigDigest, r3?.sigDigest, "다른 위반 경로·규칙이면 다른 sigDigest");
    assert.notEqual(verifySignature(r1!), verifySignature(r3!));
  });

  it("llm_judge는 기존대로 skipped를 유지한다", async () => {
    const [r] = await runChecks([{ type: "llm_judge", criteria: ["명확성"] }], { output: "ok", workspace: SHORT_TMP });
    assert.equal(r?.verdict, "skipped");
  });

  it("ReDoS 우회 패턴과 대상 문자열 상한 초과를 빠르게 차단한다", async () => {
    const bypassPatterns = ["(a|aa)+$", "^(a|a?)+$", "(a|b|ab)*c", "a*a*a*a*a*a*a*a*b", "(a+)+", "(a*)(a*b)", "(a)\\1+", "(?=a)a+"];
    const evilInput = JSON.stringify({ s: `${"a".repeat(40)}!` });
    const t0 = Date.now();
    for (const pattern of bypassPatterns) {
      const [r] = await runChecks(
        [{ type: "output_schema", schema: { type: "object", properties: { s: { type: "string", pattern } } } }],
        { output: evilInput, workspace: SHORT_TMP },
      );
      assert.equal(r?.verdict, "error", `패턴 ${pattern}은 error로 거부돼야 한다`);
      assert.equal(r?.sigDigest, "invalid_schema");
    }
    assert.ok(Date.now() - t0 < 2_000, "모든 ReDoS 패턴이 이벤트 루프를 멈추지 않고 즉시 차단된다");

    const huge = JSON.stringify({ s: "a".repeat(70_000) });
    const [over] = await runChecks(
      [{ type: "output_schema", schema: { type: "object", properties: { s: { type: "string", pattern: "^[a-z]+$" } } } }],
      { output: huge, workspace: SHORT_TMP },
    );
    assert.equal(over?.verdict, "error");
    assert.equal(over?.sigDigest, "pattern_timeout");
  });

  it("runChecks에 직접 전달된 미지원 JSON Schema 키워드·객체 additionalProperties는 fail-open 없이 error를 반환한다", async () => {
    const unsupportedSchemas: JsonSchema[] = [
      { anyOf: [{ type: "number" }] },
      { oneOf: [{ type: "string" }] },
      { allOf: [{ type: "object" }] },
      { not: { type: "string" } },
      { $ref: "#/$defs/x" },
      { type: "array", uniqueItems: true },
      { type: "object", patternProperties: { "^x": { type: "string" } } },
      { type: "number", exclusiveMinimum: 0 },
      { type: "number", multipleOf: 2 },
      { type: "string", format: "email" },
      { type: "object", additionalProperties: { type: "string" } as unknown as boolean },
      // 출력에 없는 중첩 속성이라도 미지원 키워드가 있으면 즉시 error
      { type: "object", properties: { absent: { anyOf: [{ type: "string" }] } } },
    ];
    for (const schema of unsupportedSchemas) {
      const [r] = await runChecks([{ type: "output_schema", schema }], { output: "{}", workspace: SHORT_TMP });
      assert.equal(r?.verdict, "error", `미지원 스키마가 통과하면 안 된다: ${JSON.stringify(schema)}`);
      assert.equal(r?.sigDigest, "invalid_schema");
    }

    // 주석용 메타데이터는 정상 허용된다
    const [ok] = await runChecks(
      [{
        type: "output_schema",
        schema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          title: "응답",
          description: "설명",
          $comment: "메모",
          type: "object",
          required: ["ok"],
          properties: { ok: { type: "boolean", default: true, examples: [true] } },
        },
      }],
      { output: '{"ok": true}', workspace: SHORT_TMP },
    );
    assert.equal(ok?.verdict, "pass");
  });
});

describe("diff_nonempty 검증기", () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "tester",
        GIT_AUTHOR_EMAIL: "tester@example.com",
        GIT_COMMITTER_NAME: "tester",
        GIT_COMMITTER_EMAIL: "tester@example.com",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  function initRepo(prefix = "ev-diff-"): string {
    const dir = fs.mkdtempSync(path.join(SHORT_TMP, prefix));
    git(dir, "init", "-b", "main");
    fs.writeFileSync(path.join(dir, "app.txt"), "v1\n");
    git(dir, "add", "app.txt");
    git(dir, "commit", "-m", "init");
    return dir;
  }

  it("깨끗한 저장소는 fail과 sigDigest='empty_diff'를 반환한다", async () => {
    const repo = initRepo();
    const emptyRepo = fs.mkdtempSync(path.join(SHORT_TMP, "ev-diff-empty-"));
    try {
      git(emptyRepo, "init", "-b", "main");
      const [r1] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(r1?.verdict, "fail");
      assert.equal(r1?.sigDigest, "empty_diff");

      const [r2] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: emptyRepo });
      assert.equal(r2?.verdict, "fail");
      assert.equal(r2?.sigDigest, "empty_diff");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(emptyRepo, { recursive: true, force: true });
    }
  });

  it("수정(unstaged)·스테이징(staged)·untracked 파일이 있으면 pass한다", async () => {
    const repo = initRepo();
    try {
      // 1. unstaged 수정
      fs.writeFileSync(path.join(repo, "app.txt"), "v2\n");
      const [mod] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(mod?.verdict, "pass");
      assert.match(String(mod?.evidence), /app\.txt/);

      // 2. staged 변경
      git(repo, "add", "app.txt");
      const [staged] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(staged?.verdict, "pass");
      assert.match(String(staged?.evidence), /app\.txt/);

      // 원복 후 3. untracked 파일
      git(repo, "reset", "--hard", "HEAD");
      fs.writeFileSync(path.join(repo, "new-file.txt"), "hello\n");
      const [untracked] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(untracked?.verdict, "pass");
      assert.match(String(untracked?.evidence), /new-file\.txt/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("커밋된 diff를 감지하고, 브랜치만 만든 상태나 빈 커밋은 fail한다", async () => {
    const repo = initRepo();
    try {
      // clone 워크스페이스 패턴: 다중 커밋 저장소에서 결과 브랜치를 막 만든 직후(변경 없음) → fail
      fs.writeFileSync(path.join(repo, "app.txt"), "v2\n");
      git(repo, "add", "app.txt");
      git(repo, "commit", "-m", "second");
      git(repo, "switch", "-c", "evo/m_test");

      const [freshBranch] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(freshBranch?.verdict, "fail");
      assert.equal(freshBranch?.sigDigest, "empty_diff");

      // 빈 커밋만 만든 경우 → fail
      git(repo, "commit", "--allow-empty", "-m", "empty");
      const [emptyCommit] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(emptyCommit?.verdict, "fail");
      assert.equal(emptyCommit?.sigDigest, "empty_diff");

      // 실제 변경을 커밋한 경우 → pass
      fs.writeFileSync(path.join(repo, "fix.txt"), "fixed\n");
      git(repo, "add", "fix.txt");
      git(repo, "commit", "-m", "fix");
      const [committed] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(committed?.verdict, "pass");
      assert.match(String(committed?.evidence), /fix\.txt/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("단일 브랜치 다중 커밋 클린 저장소는 HEAD~1 폴백으로 오탐 pass하지 않고 no_baseline error를 반환한다", async () => {
    const repo = initRepo();
    try {
      fs.writeFileSync(path.join(repo, "app.txt"), "updated\n");
      git(repo, "add", "app.txt");
      git(repo, "commit", "-m", "update");
      const [r] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(r?.verdict, "error");
      assert.equal(r?.sigDigest, "no_baseline");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("detached 소스 clone(로컬 기준 브랜치 없음)은 클린 시 fail, 커밋 후 pass한다", async () => {
    const base = fs.mkdtempSync(path.join(SHORT_TMP, "ev-diff-det-"));
    const src = path.join(base, "src");
    const clone = path.join(base, "clone");
    try {
      fs.mkdirSync(src);
      git(src, "init", "-b", "main");
      fs.writeFileSync(path.join(src, "a.txt"), "v1\n");
      git(src, "add", "a.txt");
      git(src, "commit", "-m", "c1");
      fs.writeFileSync(path.join(src, "a.txt"), "v2\n");
      git(src, "add", "a.txt");
      git(src, "commit", "-m", "c2");
      const c2 = git(src, "rev-parse", "HEAD");
      fs.writeFileSync(path.join(src, "a.txt"), "v3\n");
      git(src, "add", "a.txt");
      git(src, "commit", "-m", "c3");
      // 과거 커밋에 detached 상태 → git clone 시 로컬 main 브랜치가 생성되지 않는다
      git(src, "checkout", "--detach", c2);

      git(base, "clone", "--no-local", "--template=", "--", src, clone);
      git(clone, "switch", "-c", "evo/m_det");
      git(clone, "remote", "remove", "origin");

      const [clean] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: clone });
      assert.equal(clean?.verdict, "fail");
      assert.equal(clean?.sigDigest, "empty_diff");

      fs.writeFileSync(path.join(clone, "fix.txt"), "fixed\n");
      git(clone, "add", "fix.txt");
      git(clone, "commit", "-m", "fix");
      const [afterCommit] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: clone });
      assert.equal(afterCommit?.verdict, "pass");
      assert.match(String(afterCommit?.evidence), /fix\.txt/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("upstream이 HEAD보다 앞서 있으면 역방향 diff로 오탐 pass하지 않고 fail하며, HEAD가 앞서 커밋하면 pass한다", async () => {
    const base = fs.mkdtempSync(path.join(SHORT_TMP, "ev-diff-up-"));
    const origin = path.join(base, "origin.git");
    const workA = path.join(base, "a");
    const workB = path.join(base, "b");
    try {
      fs.mkdirSync(origin);
      git(origin, "init", "--bare", "-b", "main");
      git(base, "clone", origin, workA);
      fs.writeFileSync(path.join(workA, "a.txt"), "v1\n");
      git(workA, "add", "a.txt");
      git(workA, "commit", "-m", "c1");
      git(workA, "push", "-u", "origin", "main");

      git(base, "clone", origin, workB);
      fs.writeFileSync(path.join(workB, "b.txt"), "from-b\n");
      git(workB, "add", "b.txt");
      git(workB, "commit", "-m", "remote-ahead");
      git(workB, "push", "origin", "main");

      // workA에서 fetch만 해서 @{upstream}이 HEAD보다 앞서게 만든다
      git(workA, "fetch", "origin");
      const [behind] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: workA });
      assert.equal(behind?.verdict, "fail");
      assert.equal(behind?.sigDigest, "empty_diff");

      // workB에서 추가 커밋하면 HEAD가 upstream보다 앞서므로 pass
      fs.writeFileSync(path.join(workB, "local.txt"), "local-change\n");
      git(workB, "add", "local.txt");
      git(workB, "commit", "-m", "local-ahead");
      const [ahead] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: workB });
      assert.equal(ahead?.verdict, "pass");
      assert.match(String(ahead?.evidence), /local\.txt/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("CRLF(.gitattributes text eol=crlf) 클린 저장소는 오탐 pass하지 않고 fail한다", async () => {
    const repo = fs.mkdtempSync(path.join(SHORT_TMP, "ev-diff-crlf-"));
    try {
      git(repo, "init", "-b", "main");
      fs.writeFileSync(path.join(repo, ".gitattributes"), "* text eol=crlf\n");
      fs.writeFileSync(path.join(repo, "win.txt"), "line1\r\nline2\r\n");
      git(repo, "add", ".gitattributes", "win.txt");
      git(repo, "commit", "-m", "init-crlf");

      const [r] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
      assert.equal(r?.verdict, "fail");
      assert.equal(r?.sigDigest, "empty_diff");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("정상 clone·최소 config·user.name/email·점이 든 브랜치/리모트 이름은 허용 목록을 통과한다", async () => {
    const base = fs.mkdtempSync(path.join(SHORT_TMP, "ev-diff-okcfg-"));
    const src = path.join(base, "src");
    const clone = path.join(base, "clone");
    try {
      fs.mkdirSync(src);
      git(src, "init", "-b", "main");
      fs.writeFileSync(path.join(src, "a.txt"), "v1\n");
      git(src, "add", "a.txt");
      git(src, "commit", "-m", "init");

      // prepareWorkspace와 동일한 clone 절차
      git(base, "clone", "--no-local", "--template=", "--", src, clone);
      git(clone, "switch", "-c", "evo/m_1.2");
      git(clone, "remote", "remove", "origin");
      git(clone, "config", "user.name", "Worker");
      git(clone, "config", "user.email", "worker@example.com");
      git(clone, "config", "remote.my.origin.url", src);
      git(clone, "config", "remote.my.origin.fetch", "+refs/heads/*:refs/remotes/my.origin/*");
      git(clone, "config", "branch.feat.v1.remote", "my.origin");
      git(clone, "config", "branch.feat.v1.merge", "refs/heads/main");

      const [clean] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: clone });
      assert.equal(clean?.verdict, "fail");
      assert.equal(clean?.sigDigest, "empty_diff");

      fs.writeFileSync(path.join(clone, "a.txt"), "v2\n");
      const [dirty] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: clone });
      assert.equal(dirty?.verdict, "pass");

      // resetCloneConfig가 작성하는 최소 config에서도 정상 판정
      fs.writeFileSync(path.join(clone, ".git", "config"), "[core]\nrepositoryformatversion = 0\nfilemode = true\nbare = false\n");
      const [minCfg] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: clone });
      assert.equal(minCfg?.verdict, "pass");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("promisor+uploadpack(HEAD 트리 객체 삭제)·sshCommand·filter·diff·include·worktree 등 비허용 로컬 git config는 즉시 unsafe_git_config error로 차단하고 외부 명령을 실행하지 않는다", async () => {
    // 1. promisor + uploadpack 지연 fetch 재현 (HEAD 트리 객체 삭제)
    const promRepo = initRepo("ev-diff-prom-");
    try {
      const headTree = git(promRepo, "rev-parse", "HEAD^{tree}");
      const objPath = path.join(promRepo, ".git", "objects", headTree.slice(0, 2), headTree.slice(2));
      git(promRepo, "config", "core.repositoryformatversion", "1");
      git(promRepo, "config", "extensions.partialClone", "origin");
      git(promRepo, "config", "remote.origin.url", promRepo);
      git(promRepo, "config", "remote.origin.promisor", "true");
      git(promRepo, "config", "remote.origin.uploadpack", "touch PW_PROMISOR; git-upload-pack");
      fs.rmSync(objPath, { force: true });

      const pwFile = path.join(promRepo, "PW_PROMISOR");
      assert.equal(fs.existsSync(pwFile), false, "검증기 호출 직전 PW가 없어야 한다");
      const [r] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: promRepo });
      assert.equal(r?.verdict, "error");
      assert.equal(r?.sigDigest, "unsafe_git_config");
      assert.equal(fs.existsSync(pwFile), false, "검증기 호출 후에도 PW가 생성되면 안 된다");
    } finally {
      fs.rmSync(promRepo, { recursive: true, force: true });
    }

    // 2. 개별 위험 키·외부 프로토콜 URL·include·worktreeConfig 차단
    const badConfigs: [string, string, string][] = [
      ["filter.pwn.clean", "touch PWNED; cat", "PWNED"],
      ["filter.My.Pwn=1.clean", "touch PWNED_EQ; cat", "PWNED_EQ"],
      ["diff.external", "touch PWNED_DIFF", "PWNED_DIFF"],
      ["diff.pwn.textconv", "touch PWNED_TC", "PWNED_TC"],
      ["core.fsmonitor", "touch PWNED_FS", "PWNED_FS"],
      ["core.sshCommand", "touch PWNED_SSH", "PWNED_SSH"],
      ["core.hooksPath", "/tmp/evil-hooks", "PWNED_HOOK"],
      ["core.worktree", "__SELF__", "PWNED_WT"],
      ["extensions.worktreeConfig", "true", "PWNED_WTCFG"],
      ["include.path", "/tmp/evil.gitconfig", "PWNED_INC"],
      ["remote.origin.url", "ext::sh -c 'touch PWNED_EXT'", "PWNED_EXT"],
      ["remote.origin.url", "-oProxyCommand=touch PWNED_DASH", "PWNED_DASH"],
    ];
    for (const [key, rawVal, marker] of badConfigs) {
      const repo = initRepo("ev-diff-badcfg-");
      const val = rawVal === "__SELF__" ? repo : rawVal;
      try {
        fs.writeFileSync(path.join(repo, ".gitattributes"), "* filter=pwn diff=pwn\n");
        git(repo, "config", key, val);
        fs.writeFileSync(path.join(repo, "app.txt"), "changed\n");
        assert.equal(fs.existsSync(path.join(repo, marker)), false);
        const [res] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: repo });
        assert.equal(res?.verdict, "error", `${key}=${val}은 error로 차단돼야 한다`);
        assert.equal(res?.sigDigest, "unsafe_git_config", `${key} sigDigest는 unsafe_git_config여야 한다`);
        assert.equal(fs.existsSync(path.join(repo, marker)), false, `${key} 설정에서 ${marker}가 생성되면 안 된다`);
      } finally {
        fs.rmSync(repo, { recursive: true, force: true });
      }
    }
  });

  it("Git 저장소가 아니거나 존재하지 않는 폴더, 상위 Git 저장소 하위 비-루트 폴더는 error를 반환한다", async () => {
    const nonGit = fs.mkdtempSync(path.join(SHORT_TMP, "ev-nongit-"));
    const repo = initRepo();
    const subDir = path.join(repo, "subdir");
    fs.mkdirSync(subDir);
    try {
      const [r1] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: nonGit });
      assert.equal(r1?.verdict, "error");
      assert.match(String(r1?.evidence), /Git 저장소가 아닙니다/);

      const [r2] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: path.join(nonGit, "missing") });
      assert.equal(r2?.verdict, "error");
      assert.match(String(r2?.evidence), /찾을 수 없습니다/);

      const [r3] = await runChecks([{ type: "diff_nonempty" }], { output: "", workspace: subDir });
      assert.equal(r3?.verdict, "error");
      assert.match(String(r3?.evidence), /Git 저장소/);
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
