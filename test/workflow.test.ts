import { SCHEMA_VERSION } from "../src/db/schema.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { isBusy, openDb, withBusyRetry } from "../src/db/db.js";
import { SCHEMA_V1 } from "../src/db/schema.js";
import { compare, evalExpr, parseExpr, parseJsonOutput } from "../src/workflow/expr.js";
import { loadWorkflow, readWorkflowFile, registerWorkflow } from "../src/workflow/registry.js";
import { buildManifest } from "../src/engine/bundle.js";
import { renderTemplate } from "../src/workflow/template.js";
import { MAX_TRANSIENT_REROUTES } from "../src/workflow/types.js";
import { resolveInputs, validateWorkflow } from "../src/workflow/validate.js";
import { stripNodeWarnings } from "./helpers.js";

const REPO = path.resolve(import.meta.dirname, "..", "..");
const CLI = path.resolve(import.meta.dirname, "..", "src", "cli.js");

function check(yaml: string, files: Record<string, string> = {}) {
  return validateWorkflow({ yaml, files });
}
function errorsOf(yaml: string, files: Record<string, string> = {}): string[] {
  const r = check(yaml, files);
  assert.equal(r.ok, false, "거부돼야 한다");
  return r.ok ? [] : r.errors;
}

const GOOD = `
id: three
version: 1
inputs:
  topic: { type: string, required: true }
steps:
  - id: analyze
    kind: research
    prompt: "주제 {{inputs.topic}}"
  - id: fix
    depends_on: [analyze]
    when: "steps.analyze.output.needs_fix == true"
    prompt: "고쳐라 {{steps.analyze.output.summary}}"
  - id: report
    depends_on: [fix]
    optional_inputs: [fix]
    prompt: "보고 {{steps.fix.output}} 생략={{steps.fix.skipped}}"
`;

describe("워크플로우 검사기", () => {
  it("정상 정의: 깊이·기본값이 채워진다", () => {
    const r = check(GOOD);
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    assert.deepEqual(r.def.steps.map((s) => [s.id, s.depth]), [["analyze", 0], ["fix", 1], ["report", 2]]);
    assert.deepEqual(r.def.steps[0]!.retry, { max_attempts: 3, same_agent_retries: 1, max_transient_reroutes: 3 });
    assert.equal(r.def.steps[0]!.timeout_minutes, 20);
    assert.equal(r.def.steps[1]!.when?.clauses.length, 1);
  });

  it("route.effort는 고정한 에이전트와 함께 영문 소문자로만 받는다", () => {
    const step = (route: string) => `id: e\nversion: 1\nsteps: [{ id: a, prompt: x, route: { ${route} } }]`;
    const r = check(step("agent: claude, effort: xhigh"));
    assert.equal(r.ok && r.def.steps[0]!.effort, "xhigh");
    for (const route of ["effort: high", "agent: claude, effort: '--x'", "agent: claude, effort: 3"]) {
      assert.match(errorsOf(step(route)).join(), /route\.effort/);
    }
  });

  it("guard는 그것을 지킬 수 있는 에이전트로 고정한 단계에서만 받는다", () => {
    const step = (route: string, guard: string) => `id: g\nversion: 1\nsteps: [{ id: a, prompt: x, route: { ${route} }, guard: ${guard} }]`;
    const full = '{ deny_tools: ["Bash(git commit*)"], max_turns: 3, hooks: [{ on: before_tool, tools: Edit, run: "exit 2" }, { on: stop, run: "true" }] }';
    const r = check(step("agent: claude", full));
    assert.deepEqual(r.ok && r.def.steps[0]!.guard, {
      deny_tools: ["Bash(git commit*)"], max_turns: 3, hooks: [{ on: "before_tool", tools: "Edit", run: "exit 2" }, { on: "stop", run: "true" }],
    });
    for (const route of ["agent: codex", "prefer: [claude]"]) assert.match(errorsOf(step(route, full)).join(), /guard: route\.agent/);
    for (const [guard, where] of [
      ["{ max_turns: 0 }", /max_turns/], ["{ deny_tools: [' '] }", /deny_tools/], ["{ deny: [] }", /모르는 필드/],
      ["{ hooks: [{ on: later, run: a }] }", /\.on/], ["{ hooks: [{ on: stop }] }", /\.run/],
      ["{ hooks: [{ on: stop, tools: Edit, run: a }] }", /\.tools/], ["{ hooks: [{ on: before_tool, tools: '(', run: a }] }", /정규식/],
      ["{ mcp: { config: a.json, servers: [{ name: n }] } }", /mcp\.config/], ["{ mcp: { config: /a.json } }", /mcp\.servers/],
      ["{ mcp: { config: /a.json, servers: [{ name: 'a b' }] } }", /\.name/], ["{ mcp: { config: /a.json, servers: [{ name: n, tools: ['*'] }] } }", /\.tools/],
    ] as const) assert.match(errorsOf(step("agent: claude", guard)).join(), where);
    const mcp = check(step("agent: claude", "{ mcp: { config: /a.json, servers: [{ name: notes, tools: [look] }, { name: web }] } }"));
    assert.deepEqual(mcp.ok && mcp.def.steps[0]!.guard?.mcp, { config: "/a.json", servers: [{ name: "notes", tools: ["look"] }, { name: "web", tools: [] }] });
  });

  it("거부: DAG 순환은 경로를 보여 준다", () => {
    const errs = errorsOf(`
id: loop
version: 1
steps:
  - { id: a, prompt: x, depends_on: [c] }
  - { id: b, prompt: x, depends_on: [a] }
  - { id: c, prompt: x, depends_on: [b] }
`);
    assert.equal(errs.length, 1);
    assert.match(errs[0]!, /^steps: DAG 순환: (a → b → c → a|b → c → a → b|c → a → b → c)$/);
  });

  it("거부: 모르는 필드는 위치와 비슷한 이름을 알려 준다", () => {
    const errs = errorsOf(`
id: typo
version: 1
stepz: []
steps:
  - id: a
    prompt: x
    depend_on: [b]
    verify:
      - { type: expr, check: "output.x == 1", extra: 1 }
`);
    assert.deepEqual(errs, [
      "(최상위): 모르는 필드 'stepz' (혹시 'steps'?)",
      "steps[0] a: 모르는 필드 'depend_on' (혹시 'depends_on'?)",
      "steps[0] a.verify[0]: 모르는 필드 'extra'",
    ]);
  });

  it("거부: 조건부 단계 출력을 쓰면서 optional_inputs가 없다", () => {
    const errs = errorsOf(GOOD.replace("    optional_inputs: [fix]\n", ""));
    assert.deepEqual(errs, ["steps[2] report: 조건부 단계 'fix'(when 있음)의 출력을 쓰므로 optional_inputs: [fix] 선언이 필요합니다"]);
  });

  it("skipped만 참조하면 optional_inputs 없이도 된다", () => {
    const r = check(GOOD.replace("    optional_inputs: [fix]\n", "").replace("{{steps.fix.output}} ", ""));
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  });

  it("거부: 중복 id·없는 의존·키 규칙·prompt 둘 다·조상 아닌 참조·선언 안 한 입력", () => {
    const errs = errorsOf(`
id: "bad id"
version: 0
steps:
  - { id: a, prompt: "{{inputs.nope}}" }
  - { id: a, prompt: x, prompt_file: y.md }
  - { id: b, prompt: "{{steps.c.output}}", depends_on: [ghost] }
  - { id: c, prompt: x }
`);
    assert.deepEqual(errs, [
      `id: 워크플로우 id "bad id"이(가) 키 규칙 ^[A-Za-z0-9_.-]{1,40}$('.'·'..' 제외)에 맞지 않습니다`,
      "version: 1 이상의 정수여야 합니다 (받은 값 0)",
      "steps[1]: 중복 id 'a'",
      "steps[0] a.prompt: {{inputs.nope}}: 선언하지 않은 입력 'nope'",
      "steps[1] a: prompt와 prompt_file 중 정확히 하나가 있어야 합니다",
      "steps[2] b.depends_on: 없는 단계 'ghost'에 의존합니다",
      "steps[2] b: 단계 'c'을(를) 참조하지만 depends_on으로 이어진 앞 단계가 아닙니다",
    ]);
  });

  it("거부: MVP 밖의 when·expr 문법", () => {
    const base = (when: string) => `
id: w
version: 1
steps:
  - { id: a, prompt: x }
  - { id: b, prompt: x, depends_on: [a], when: "${when}" }
`;
    assert.match(errorsOf(base("steps.a.output.x == 1 || steps.a.output.y == 2"))[0]!, /'\|\|'는 지원하지 않습니다/);
    assert.match(errorsOf(base("(steps.a.output.x == 1)"))[0]!, /지원하지 않는 문법 '\('/);
    assert.match(errorsOf(base("steps.a.output.x == steps.a.output.y"))[0]!, /리터럴/);
    assert.match(errorsOf(base("steps.a.skipped == true"))[0]!, /steps\.<id>\.output\.<필드>만/);
    const v = errorsOf(`
id: w
version: 1
steps:
  - id: a
    prompt: x
    verify: [{ type: expr, check: "len(output.x) > 1" }]
`);
    assert.match(v[0]!, /^steps\[0\] a\.verify\[0\]\.check: /);
  });

  it("prompt_file은 내용까지 해시에 들어가고, 못 읽으면 거부한다", () => {
    const y = "id: pf\nversion: 1\nsteps:\n  - { id: a, prompt_file: p.md }\n";
    assert.deepEqual(errorsOf(y), ["steps[0] a.prompt_file: 'p.md'을(를) 읽을 수 없습니다"]);
    const r = check(y, { "p.md": "안녕 {{steps.a.output}}" });
    assert.equal(r.ok, false, "자기 자신 참조도 조상 규칙으로 거부");
    assert.ok(check(y, { "p.md": "안녕" }).ok);
  });

  it("실행 시 입력 검사: 필수 누락·모르는 입력·기본값", () => {
    const r = check(`
id: i
version: 1
inputs:
  repo: { type: path, required: true }
  n: { type: number, default: 3 }
steps: [{ id: a, prompt: "{{inputs.repo}} {{inputs.n}}" }]
`);
    assert.ok(r.ok);
    assert.deepEqual(resolveInputs(r.def, { extra: "1" }), {
      ok: false,
      errors: ["inputs.extra: 워크플로우 'i'에 없는 입력입니다 (가능: repo, n)", "inputs.repo: 필수 입력이 없습니다 (repo=<값>)"],
    });
    const ok = resolveInputs(r.def, { repo: "/x" });
    assert.ok(ok.ok);
    assert.deepEqual({ ...ok.inputs }, { repo: "/x", n: "3" });
  });

  it("예시 workflows/example-3step.yaml이 통과한다", () => {
    const src = readWorkflowFile(path.join(REPO, "workflows", "example-3step.yaml"));
    const r = validateWorkflow(src);
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    assert.deepEqual(r.def.steps.map((s) => s.id), ["analyze", "fix", "report"]);
    assert.ok(r.def.steps[1]!.when, "fix는 when이 있다");
  });

  it("output_schema: 인라인 YAML 객체와 JSON 문자열을 모두 허용하고, 누락·잘못된 스키마·ReDoS 패턴은 등록 거부한다", () => {
    const inlineOk = check(`
id: os-inline
version: 1
steps:
  - id: a
    prompt: x
    verify:
      - type: output_schema
        schema:
          type: object
          required: [ok]
          additionalProperties: false
          properties:
            ok: { type: boolean }
            code: { type: string, pattern: "^[A-Z]{2}-[0-9]+$", minLength: 4, maxLength: 10 }
`);
    assert.ok(inlineOk.ok, inlineOk.ok ? "" : inlineOk.errors.join("\n"));
    assert.deepEqual(inlineOk.def.steps[0]!.verify[0], {
      type: "output_schema",
      schema: {
        type: "object",
        required: ["ok"],
        additionalProperties: false,
        properties: {
          ok: { type: "boolean" },
          code: { type: "string", pattern: "^[A-Z]{2}-[0-9]+$", minLength: 4, maxLength: 10 },
        },
      },
    });

    const jsonStrOk = check(`
id: os-str
version: 1
steps:
  - id: a
    prompt: x
    verify:
      - type: output_schema
        schema: '{"type":"object","required":["n"],"properties":{"n":{"type":"integer","minimum":0,"maximum":10}}}'
`);
    assert.ok(jsonStrOk.ok, jsonStrOk.ok ? "" : jsonStrOk.errors.join("\n"));
    assert.deepEqual(jsonStrOk.def.steps[0]!.verify[0], {
      type: "output_schema",
      schema: {
        type: "object",
        required: ["n"],
        properties: { n: { type: "integer", minimum: 0, maximum: 10 } },
      },
    });

    assert.match(
      errorsOf(`
id: os-missing
version: 1
steps:
  - { id: a, prompt: x, verify: [{ type: output_schema }] }
`)[0]!,
      /schema가 필요합니다/,
    );

    assert.match(
      errorsOf(`
id: os-bad-json
version: 1
steps:
  - { id: a, prompt: x, verify: [{ type: output_schema, schema: "{not json" }] }
`)[0]!,
      /유효한 JSON이 아닙니다/,
    );

    assert.match(
      errorsOf(`
id: os-not-obj
version: 1
steps:
  - { id: a, prompt: x, verify: [{ type: output_schema, schema: "[1,2,3]" }] }
`)[0]!,
      /JSON Schema는 객체여야 합니다/,
    );

    const badSchemaErrs = errorsOf(`
id: os-bad-fields
version: 1
steps:
  - id: a
    prompt: x
    verify:
      - type: output_schema
        schema:
          type: badtype
          required: "not-array"
          additionalProperties: "nope"
          minLength: 10
          maxLength: 2
          pattern: "(a+)+"
          minimum: 5
          maximum: 1
          minItems: 3
          maxItems: 1
`);
    assert.ok(badSchemaErrs.some((e) => e.includes(".type:")));
    assert.ok(badSchemaErrs.some((e) => e.includes(".required:")));
    assert.ok(badSchemaErrs.some((e) => e.includes(".additionalProperties:")));
    assert.ok(badSchemaErrs.some((e) => e.includes(".minLength:")));
    assert.ok(badSchemaErrs.some((e) => e.includes(".pattern:") && e.includes("ReDoS")));
    assert.ok(badSchemaErrs.some((e) => e.includes(".minimum:")));
    assert.ok(badSchemaErrs.some((e) => e.includes(".minItems:")));

    assert.match(
      errorsOf(`
id: os-long-pattern
version: 1
steps:
  - id: a
    prompt: x
    verify:
      - type: output_schema
        schema:
          type: string
          pattern: "${"a".repeat(300)}"
`)[0]!,
      /pattern 길이는 256자를 초과할 수 없습니다/,
    );

    assert.match(
      errorsOf(`
id: os-invalid-regex
version: 1
steps:
  - id: a
    prompt: x
    verify:
      - type: output_schema
        schema:
          type: string
          pattern: "[unclosed"
`)[0]!,
      /유효한 정규식이 아닙니다/,
    );

    // ReDoS 우회 패턴 4종 + 역참조·전후방 탐색 모두 등록 거부
    for (const pat of ["(a|aa)+$", "^(a|a?)+$", "(a|b|ab)*c", "a*a*a*a*a*a*a*a*b", "(a)\\1+", "(?=a)a+"]) {
      const errs = errorsOf(`
id: os-redos
version: 1
steps:
  - id: a
    prompt: x
    verify:
      - type: output_schema
        schema:
          type: string
          pattern: ${JSON.stringify(pat)}
`);
      assert.ok(errs.some((e) => e.includes(".pattern:") && e.includes("ReDoS")), `ReDoS 패턴 거부 실패: ${pat} → ${errs.join("; ")}`);
    }

    // 미지원 JSON Schema 키워드는 fail-open 없이 등록 거부
    const unsupportedErrs = errorsOf(`
id: os-unsupported
version: 1
steps:
  - id: a
    prompt: x
    verify:
      - type: output_schema
        schema:
          type: object
          anyOf: [{ type: object }]
          oneOf: [{ type: object }]
          $ref: "#/$defs/foo"
          uniqueItems: true
          patternProperties: { "^x": { type: string } }
          exclusiveMinimum: 0
          multipleOf: 2
          format: email
`);
    for (const kw of ["anyOf", "oneOf", "$ref", "uniqueItems", "patternProperties", "exclusiveMinimum", "multipleOf", "format"]) {
      assert.ok(unsupportedErrs.some((e) => e.includes(`'${kw}'`)), `미지원 키워드 ${kw} 거부 누락`);
    }

    // 주석용 메타데이터는 허용
    const metaOk = check(`
id: os-meta
version: 1
steps:
  - id: a
    prompt: x
    verify:
      - type: output_schema
        schema:
          $schema: "https://json-schema.org/draft/2020-12/schema"
          title: 테스트
          description: 설명
          $comment: 주석
          type: object
          properties:
            x: { type: string, default: "a", examples: ["a", "b"] }
`);
    assert.ok(metaOk.ok, metaOk.ok ? "" : metaOk.errors.join("\n"));
  });

  it("workflows/ 아래 6종(example-3step + 실전 5종)이 정적 검증과 격리된 evoroute workflow add CLI 등록을 모두 통과한다", () => {
    const wfDir = path.join(REPO, "workflows");
    const files = fs.readdirSync(wfDir).filter((f) => f.endsWith(".yaml")).sort();
    assert.deepEqual(files, [
      "deep-research.yaml",
      "example-3step.yaml",
      "repo-fix.yaml",
      "repo-review.yaml",
      "research-brief.yaml",
      "sms-triage.yaml",
    ]);

    const defs = new Map<string, ReturnType<typeof validateWorkflow>>();
    for (const file of files) {
      const src = readWorkflowFile(path.join(wfDir, file));
      const res = validateWorkflow(src);
      assert.ok(res.ok, `${file}: ${res.ok ? "" : res.errors.join("\n")}`);
      defs.set(res.def.id, res);
    }

    // 핵심 실전 워크플로우 계약 확인
    const brief = defs.get("research-brief");
    assert.ok(brief?.ok);
    assert.equal(brief.def.steps.length, 2);
    assert.ok(brief.def.steps.every((s) => s.verify.some((v) => v.type === "output_nonempty")));

    const review = defs.get("repo-review");
    assert.ok(review?.ok);
    assert.equal(review.def.inputs.repo_path?.type, "path");
    assert.ok(review.def.steps.every((s) => s.workspace === "shared_readonly" && s.permission_profile === "read-only"));

    const fix = defs.get("repo-fix");
    assert.ok(fix?.ok);
    assert.equal(fix.def.inputs.repo_path?.type, "path");
    assert.ok(fix.def.steps.every((s) => s.workspace === "clone"));
    assert.ok(fix.def.steps.some((s) => s.verify.some((v) => v.type === "diff_nonempty")));
    assert.ok(fix.def.steps.some((s) => s.verify.some((v) => v.type === "command")));

    const sms = defs.get("sms-triage");
    assert.ok(sms?.ok);
    assert.equal(sms.def.inputs.sender_label?.required, true);
    assert.equal(sms.def.inputs.message_text?.required, true);
    assert.equal(sms.def.inputs.recent_context?.required, false);
    assert.equal(sms.def.inputs.recent_context?.default, "");
    const triageStep = sms.def.steps[0]!;
    assert.equal(triageStep.permission_profile, "read-only");
    assert.equal(triageStep.workspace, "scratch");
    assert.match(triageStep.promptTemplate, /신뢰할 수 없는 외부 데이터/);
    const schemaCheck = triageStep.verify.find((v) => v.type === "output_schema");
    assert.ok(schemaCheck && schemaCheck.type === "output_schema");
    assert.deepEqual(schemaCheck.schema.required, ["need_reply", "category", "urgency", "summary", "draft_reply"]);
    assert.equal(schemaCheck.schema.additionalProperties, false);

    // 짧은 임시 경로의 격리된 EVOROUTE_HOME에서 실제 CLI `evoroute workflow add`로 6종 전부 등록·검증
    const shortTmp = process.platform === "darwin" ? "/tmp" : os.tmpdir();
    const home = fs.mkdtempSync(path.join(shortTmp, "ev-wf-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: path.join(home, "u"),
      EVOROUTE_HOME: home,
      EVOROUTE_TMUX_SOCKET: `ev-wf-${process.pid}`,
    };
    try {
      for (const file of files) {
        const r = spawnSync(process.execPath, [CLI, "workflow", "add", path.join(wfDir, file)], {
          env,
          encoding: "utf8",
          timeout: 30_000,
        });
        assert.equal(r.status, 0, `${file} 등록 실패: ${stripNodeWarnings(r.stderr)}`);
        assert.equal(stripNodeWarnings(r.stderr).trim(), "", `${file} stderr에 예상치 못한 오류`);
        assert.match(r.stdout, /^등록 [a-z0-9-]+ v1 · 단계 \d+개 · sha [0-9a-f]{12}\n$/);
      }

      const list = spawnSync(process.execPath, [CLI, "workflow", "list"], {
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(list.status, 0, stripNodeWarnings(list.stderr));
      const ids = list.stdout.trim().split("\n").map((line) => line.split("\t")[0]);
      assert.deepEqual(ids, [
        "deep-research",
        "example-3step",
        "repo-fix",
        "repo-review",
        "research-brief",
        "sms-triage",
      ]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("리뷰 1라운드 회귀 (검사기)", () => {
  it(`4: max_transient_reroutes는 단계·defaults 모두 0~${MAX_TRANSIENT_REROUTES}만 받는다 (R-8)`, () => {
    const y = (d: number, st: number) => `
id: tr
version: 1
defaults: { retry: { max_transient_reroutes: ${d} } }
steps:
  - { id: a, prompt: x, retry: { max_transient_reroutes: ${st} } }
`;
    const over = MAX_TRANSIENT_REROUTES + 1;
    assert.deepEqual(errorsOf(y(over, MAX_TRANSIENT_REROUTES)), [`defaults.retry.max_transient_reroutes: 0~${MAX_TRANSIENT_REROUTES} 사이의 정수여야 합니다 (받은 값 ${over})`]);
    assert.deepEqual(errorsOf(y(MAX_TRANSIENT_REROUTES, over + 5)), [`steps[0] a.retry.max_transient_reroutes: 0~${MAX_TRANSIENT_REROUTES} 사이의 정수여야 합니다 (받은 값 ${over + 5})`]);
    const ok = check(y(0, MAX_TRANSIENT_REROUTES));
    assert.ok(ok.ok);
    assert.equal(ok.def.steps[0]!.retry.max_transient_reroutes, MAX_TRANSIENT_REROUTES);
  });

  it("5: '.'·'..' 단계 id는 거부한다(경로는 단계 번호로 만든다: engine.test C 참고)", () => {
    const errs = errorsOf(`
id: dots
version: 1
steps:
  - { id: ".", prompt: x }
  - { id: "..", prompt: x }
  - { id: ".x", prompt: x }
`);
    assert.equal(errs.length, 2);
    assert.match(errs[0]!, /^steps\[0\] \.\.id: 단계 id "\."이\(가\) 키 규칙/);
    assert.match(errs[1]!, /^steps\[1\] \.\.\.id: 단계 id "\.\."이\(가\) 키 규칙/);
  });

  it("9: 입력·단계 이름 __proto__·constructor도 소유 키로만 다룬다", () => {
    const r = check(`
id: proto
version: 1
inputs:
  __proto__: { required: true }
  constructor: { type: string }
steps:
  - { id: __proto__, prompt: "[{{inputs.__proto__}}|{{inputs.constructor}}]" }
  - { id: constructor, depends_on: [__proto__], prompt: "{{steps.__proto__.output}}" }
`);
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    assert.deepEqual(Object.keys(r.def.inputs), ["__proto__", "constructor"]);
    assert.deepEqual(resolveInputs(r.def, {}), { ok: false, errors: ["inputs.__proto__: 필수 입력이 없습니다 (__proto__=<값>)"] });
    const given = Object.create(null) as Record<string, string>;
    given["__proto__"] = "값";
    const ins = resolveInputs(r.def, given);
    assert.ok(ins.ok);
    const steps = Object.create(null) as Record<string, { skipped: boolean; output: string }>;
    assert.equal(renderTemplate(r.def.steps[0]!.promptTemplate, { inputs: ins.inputs, steps }, ["__proto__", "constructor"], ["__proto__", "constructor"]), "[값|]");
    assert.equal(renderTemplate("{{steps.__proto__.output}}", { inputs: {}, steps: {} }, [], ["__proto__"]), "", "단계 출력 맵도 상속 키를 보지 않는다");
    const m = buildManifest({ def: r.def, src: { yaml: "y", files: {} }, sha: "s" }, ["agy"]);
    assert.deepEqual(Object.keys(m.prompts), ["__proto__", "constructor"]);
    assert.match(JSON.stringify(m.prompts), /^\{"__proto__":\{"sha256":"[0-9a-f]{64}"\},"constructor":/);
  });

  it("10: 무한·타이머 한도 초과 시간과 NUL이 든 명령은 등록을 거부한다", () => {
    const errs = errorsOf(`
id: lim
version: 1
defaults: { timeout_minutes: .inf }
steps:
  - id: a
    prompt: x
    timeout_minutes: 40000
    verify:
      - { type: command, run: "echo a\\0b" }
      - { type: command, run: "true", timeout_minutes: 1e9 }
`);
    assert.deepEqual(errs, [
      "defaults.timeout_minutes: 0보다 크고 35791 이하인 분 단위 숫자여야 합니다 (받은 값 Infinity)",
      "steps[0] a.verify[0].run: 명령에 NUL 문자를 쓸 수 없습니다",
      "steps[0] a.verify[1].timeout_minutes: 0보다 크고 35791 이하인 분 단위 숫자여야 합니다 (받은 값 1000000000)",
      "steps[0] a.timeout_minutes: 0보다 크고 35791 이하인 분 단위 숫자여야 합니다 (받은 값 40000)",
    ]);
  });
});

describe("조건식·템플릿", () => {
  it("비교 규칙", () => {
    assert.equal(compare(0.7, ">=", 0.5), true);
    assert.equal(compare("0.7", ">=", 0.5), true, "숫자 문자열은 숫자로 비교");
    assert.equal(compare(undefined, "==", null), true);
    assert.equal(compare(undefined, "!=", "x"), true);
    assert.equal(compare(undefined, ">", 1), false);
    assert.equal(compare(true, "==", true), true);
    assert.equal(compare("true", "==", true), false, "문자열 'true'와 불리언은 다르다");
    const e = parseExpr("steps.a.b.output.n > 1 && steps.a.b.output.s == 'x y'", "steps", ["a", "a.b"]);
    assert.deepEqual(e.clauses.map((c) => c.ref), [
      { root: "step", stepId: "a.b", path: ["n"] },
      { root: "step", stepId: "a.b", path: ["s"] },
    ]);
    assert.equal(evalExpr(e, (r) => (r.path[0] === "n" ? 2 : "x y")), true);
  });

  it("JSON 출력 추출: 전체·울타리·마지막 객체", () => {
    assert.deepEqual(parseJsonOutput('{"a":1}'), { a: 1 });
    assert.deepEqual(parseJsonOutput('설명\n```json\n{"a":{"b":2}}\n```\n끝'), { a: { b: 2 } });
    assert.deepEqual(parseJsonOutput('결과는 다음과 같다. {"summary": "x", "n": {"k": 1}}'), { summary: "x", n: { k: 1 } });
    assert.equal(parseJsonOutput("그냥 글"), undefined);
  });

  it("치환: 생략된 단계는 빈 값과 skipped=true", () => {
    const t = "{{inputs.t}}|{{steps.a.output.x}}|{{steps.b.output}}|{{steps.b.skipped}}|{{steps.a.skipped}}|{{steps.a.output.o}}";
    const out = renderTemplate(t, {
      inputs: { t: "주제" },
      steps: { a: { skipped: false, output: '{"x": 5, "o": {"k": [1]}}' }, b: { skipped: true, output: "무시" } },
    }, ["t"], ["a", "b"]);
    assert.equal(out, '주제|5||true|false|{"k":[1]}');
  });
});

describe("등록소와 스키마 이전", () => {
  it("등록: 스냅샷·해시 저장, 같은 버전 다른 내용은 거부", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-reg-"));
    const db = openDb(path.join(home, "e.db"));
    try {
      const r1 = registerWorkflow(db, { yaml: GOOD, files: {} });
      assert.ok(r1.ok && r1.created);
      const r2 = registerWorkflow(db, { yaml: GOOD, files: {} });
      assert.ok(r2.ok && !r2.created, "같은 내용은 그대로 둔다");
      const r3 = registerWorkflow(db, { yaml: GOOD.replace("주제 ", "주제: "), files: {} });
      assert.deepEqual(r3, { ok: false, errors: ["version: 'three' v1은(는) 이미 다른 내용으로 등록돼 있습니다. version을 올려 주세요"] });
      const row = db.prepare("SELECT yaml, sha256 FROM workflow_defs WHERE id='three'").get() as { yaml: string; sha256: string };
      assert.equal(row.yaml, GOOD);
      assert.match(row.sha256, /^[0-9a-f]{64}$/);
      assert.equal(loadWorkflow(db, "three").def.steps.length, 3);
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  const runNode = (script: string, file: string, extraArgs: string[] = [], env?: NodeJS.ProcessEnv) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const ch = spawn(process.execPath, [...extraArgs, "-e", script, file], {
        stdio: ["ignore", "pipe", "pipe"],
        ...(env ? { env } : {}),
      });
      let out = "";
      let err = "";
      ch.stdout.on("data", (d: Buffer) => (out += d.toString()));
      ch.stderr.on("data", (d: Buffer) => (err += d.toString()));
      ch.on("close", (code) => resolve({ code, out, err }));
    });

  it("E 보충: 다른 연결이 잠금을 쥔 새 DB를 열 때 journal_mode 전환이 'database is locked'로 죽지 않고 기다린다(busy_timeout 먼저)", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-busy-"));
    const file = path.join(home, "fresh.db");
    // 처음 만드는 DB(아직 rollback 저널)에 다른 프로세스가 배타 잠금을 쥔 순간: resume 둘이 동시에 처음 여는 상황
    const raw = new DatabaseSync(file);
    raw.exec("BEGIN EXCLUSIVE");
    const dbJs = path.resolve(import.meta.dirname, "..", "src", "db", "db.js");
    const script = `import(${JSON.stringify(dbJs)}).then((m) => { const d = m.openDb(process.argv[1]); console.log(d.prepare("PRAGMA journal_mode").get().journal_mode); d.close(); })`;
    const child = runNode(script, file);
    await new Promise((r) => setTimeout(r, 700));
    raw.exec("COMMIT");
    raw.close();
    const r = await child;
    fs.rmSync(home, { recursive: true, force: true });
    assert.deepEqual([r.code, r.out.trim(), stripNodeWarnings(r.err).trim()], [0, "wal", ""]);
  });

  it("E 3라운드: 빈 DB를 여러 프로세스가 동시에 처음 열어도 모두 성공한다(WAL 전환·이전을 SQLITE_BUSY에 한해 재시도)", async () => {
    const dbJs = path.resolve(import.meta.dirname, "..", "src", "db", "db.js");
    const script = `import(${JSON.stringify(dbJs)}).then((m) => { const d = m.openDb(process.argv[1]); console.log(d.prepare("PRAGMA journal_mode").get().journal_mode, d.prepare("PRAGMA user_version").get().user_version); d.close(); })`;
    for (let round = 0; round < 3; round++) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-first-"));
      const file = path.join(home, "fresh.db");
      try {
        const res = await Promise.all(Array.from({ length: 8 }, () => runNode(script, file)));
        assert.deepEqual(
          res.map((r) => [r.code, r.out.trim(), stripNodeWarnings(r.err).trim()]),
          Array.from({ length: 8 }, () => [0, `wal ${SCHEMA_VERSION}`, ""]),
          `round ${round}`,
        );
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  });

  it("E 3라운드: 처음 만드는 DB에 다른 연결이 쓰기 트랜잭션을 쥔 동안 열어도 WAL 전환이 즉시 실패하지 않고 재시도로 성공한다", async () => {
    // 다른 프로세스가 같은 빈 DB를 처음 열며 이전을 쓰는 순간. 이때 WAL 전환은 busy_timeout을 거치지 않고 바로 SQLITE_BUSY다.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-reserved-"));
    const file = path.join(home, "fresh.db");
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE t(x)");
    raw.exec("BEGIN IMMEDIATE");
    raw.exec("INSERT INTO t VALUES (1)");
    const dbJs = path.resolve(import.meta.dirname, "..", "src", "db", "db.js");
    const script = `import(${JSON.stringify(dbJs)}).then((m) => { const d = m.openDb(process.argv[1]); console.log(d.prepare("PRAGMA journal_mode").get().journal_mode); d.close(); })`;
    const child = runNode(script, file);
    await new Promise((r) => setTimeout(r, 700));
    raw.exec("COMMIT");
    raw.close();
    const r = await child;
    fs.rmSync(home, { recursive: true, force: true });
    assert.deepEqual([r.code, r.out.trim(), stripNodeWarnings(r.err).trim()], [0, "wal", ""]);
  });

  it("E 3라운드: withBusyRetry는 SQLITE_BUSY만 50ms 간격으로 제한 시간까지 다시 하고, 다른 오류는 바로 던진다", () => {
    let n = 0;
    const busy = Object.assign(new Error("database is locked"), { errcode: 5 });
    assert.equal(withBusyRetry(() => (++n < 4 ? (() => { throw busy; })() : "ok")), "ok");
    assert.equal(n, 4);
    n = 0;
    assert.throws(() => withBusyRetry(() => { n++; throw new Error("no such table: x"); }), /no such table/);
    assert.equal(n, 1, "BUSY가 아니면 다시 하지 않는다");
    const t0 = Date.now();
    assert.throws(() => withBusyRetry(() => { throw busy; }, 300), /database is locked/);
    assert.ok(Date.now() - t0 >= 300 && Date.now() - t0 < 2_000, "제한 시간이 지나면 던진다");
    assert.equal(isBusy(Object.assign(new Error("x"), { errcode: 5 | (2 << 8) })), true, "확장 코드 SQLITE_BUSY_SNAPSHOT 등");
  });

  it("E: v1 DB를 두 프로세스가 동시에 열어도 이전은 한 번만 되고 둘 다 성공한다", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-mig2-"));
    const file = path.join(home, "v1.db");
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA journal_mode=WAL;");
    raw.exec(SCHEMA_V1);
    raw.exec("PRAGMA user_version = 1");
    // 쓰기 잠금을 쥐고 있는 동안 두 프로세스가 openDb를 시작한다: 둘 다 잠금 밖에서 version=1을 읽고 잠금을 기다린다.
    raw.exec("BEGIN IMMEDIATE");
    const dbJs = path.resolve(import.meta.dirname, "..", "src", "db", "db.js");
    const script = `import(${JSON.stringify(dbJs)}).then((m) => { const d = m.openDb(process.argv[1]); console.log(d.prepare("PRAGMA user_version").get().user_version); d.close(); })`;
    const both = Promise.all([runNode(script, file), runNode(script, file)]);
    await new Promise((r) => setTimeout(r, 700));
    raw.exec("COMMIT");
    const res = await both;
    raw.close();
    try {
      assert.deepEqual(
        res.map((r) => [r.code, r.out.trim(), stripNodeWarnings(r.err).trim()]),
        [[0, String(SCHEMA_VERSION), ""], [0, String(SCHEMA_VERSION), ""]],
      );
      const db = openDb(file);
      const cols = (db.prepare("PRAGMA table_info(missions)").all() as { name: string }[]).map((c) => c.name);
      assert.ok(["runner_pid", "runner_start", "runner_token", "runner_lease_at"].every((c) => cols.includes(c)));
      db.close();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("Node 22 node:sqlite ExperimentalWarning이 stderr에 출력되어도 자식 프로세스 DB 열기 검증이 통과한다", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-warn-db-"));
    const file = path.join(home, "fresh.db");
    const preload = path.join(home, "warn-sqlite.mjs");
    fs.writeFileSync(preload, 'process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");\n');
    const dbJs = path.resolve(import.meta.dirname, "..", "src", "db", "db.js");
    const script = `import(${JSON.stringify(dbJs)}).then((m) => { const d = m.openDb(process.argv[1]); console.log(d.prepare("PRAGMA journal_mode").get().journal_mode); d.close(); })`;
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_NO_WARNINGS;
    try {
      const r = await runNode(script, file, ["--import", preload], cleanEnv);
      assert.match(r.err, /\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature/);
      assert.deepEqual([r.code, r.out.trim(), stripNodeWarnings(r.err).trim()], [0, "wal", ""]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("v1 DB를 열면 step_runs가 upstream_failed를 받도록 바뀌고 기존 행·외래 키가 유지된다", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "evoroute-mig-"));
    const file = path.join(home, "v1.db");
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA foreign_keys=ON;");
    raw.exec(SCHEMA_V1);
    raw.exec("PRAGMA user_version = 1");
    raw.exec(`INSERT INTO workflow_defs VALUES ('adhoc',1,'y','s',1);
      INSERT INTO missions (id, workflow_id, workflow_ver, inputs_json, status, source, created_at) VALUES ('m_1','adhoc',1,'{}','succeeded','cli',1);
      INSERT INTO step_runs (mission_id, step_id, kind, depends_on, depth, status) VALUES ('m_1','main','general','[]',0,'succeeded');
      INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir) VALUES ('a_1','m_1','main',1,'fake','first','succeeded','/w','/r');`);
    raw.close();
    const db = openDb(file);
    try {
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
      const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
      assert.ok(["runner_pid", "runner_start", "runner_token", "runner_lease_at"].every((c) => cols("missions").includes(c)), "v1에서 최종 스키마로 이전");
      assert.ok(cols("step_runs").includes("workspace"));
      assert.equal((db.prepare("SELECT status FROM step_runs WHERE step_id='main'").get() as { status: string }).status, "succeeded");
      db.prepare("INSERT INTO step_runs (mission_id, step_id, kind, depends_on, depth, status) VALUES ('m_1','x','general','[]',0,'upstream_failed')").run();
      assert.throws(() => db.prepare("UPDATE step_runs SET status='blocked' WHERE step_id='x'").run(), /CHECK/);
      assert.throws(
        () => db.prepare("INSERT INTO attempts (id, mission_id, step_id, seq, agent, reason, status, workspace, run_dir) VALUES ('a_2','m_1','nope',1,'fake','first','running','/w','/r')").run(),
        /FOREIGN KEY/,
      );
    } finally {
      db.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
