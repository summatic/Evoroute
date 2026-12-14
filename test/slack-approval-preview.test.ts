import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { capability, invokeCapability, validateCapabilityInput } from "../src/capabilities/registry.js";
import { createInteraction, getInteraction } from "../src/interactions/store.js";
import type { InteractionView } from "../src/interactions/types.js";
import { combineOpsRedactor } from "../src/ops/redact.js";
import { listReminders } from "../src/reminders/store.js";
import {
  APPROVAL_CONTINUES,
  APPROVAL_MAX_SECTIONS,
  APPROVAL_SECTION_MAX,
  approvalDisplayJson,
  approvalFields,
  approvalHeading,
  buildApprovalPreview,
  fieldsMatchInput,
  HIDDEN_MARK,
  redactApprovalUrl,
  splitApprovalDisplay,
} from "../src/slack/approval-preview.js";
import { esc } from "../src/slack/format.js";
import { renderAuthorizedHomeView } from "../src/slack/home.js";
import { ACTION_PREFIX, handleBlockActions, renderInteractionCard } from "../src/slack/interactive.js";
import { makeRedactor } from "../src/slack/redact.js";
import type { SlackBlock } from "../src/slack/transport.js";
import { makeRunner } from "./helpers.js";
import { ALLOWED_CHANNEL, ALLOWED_USER, FakeSlack } from "./slack-fake.js";

/**
 * F01: 채널 카드와 App Home의 도구 실행 승인 화면이 실행에 쓰는 정규화 입력을 사람이 읽는 항목과
 * '정확한 실행 입력'으로 빠짐없이 보이는지, 전체를 보일 수 없으면 승인 버튼을 내리고 이유를 안내하는지 확인한다.
 */

const NOW = 1_797_000_000_000;
const slackSettings = {
  EVOROUTE_SLACK_ENABLED: "1",
  EVOROUTE_SLACK_ALLOWED_USERS: ALLOWED_USER,
  EVOROUTE_SLACK_ALLOWED_CHANNELS: ALLOWED_CHANNEL,
  EVOROUTE_GOOGLE_ENABLED: "1",
  EVOROUTE_OPS_JSON: JSON.stringify({ enabled: false, disk_min_gb: 0, alert_channel: ALLOWED_CHANNEL, check_interval_seconds: 60 }),
};
const mask = combineOpsRedactor(makeRedactor());
type TestRunner = ReturnType<typeof makeRunner>["runner"];

const unesc = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const textOf = (b: SlackBlock): string => ((b as { text?: { text?: string } }).text?.text ?? "");
const isCode = (b: SlackBlock): boolean => b.type === "section" && textOf(b).startsWith("```\n");
const isHeading = (b: SlackBlock): boolean => b.type === "section" && /^\*[^\n*]+ 승인\*$/.test(textOf(b));

/** 화면의 '정확한 실행 입력' 코드 블록들에서 JSON 글을 되살린다(Slack 이스케이프를 풀고 ↩ 이어짐을 붙인다). */
function readDisplayedJson(blocks: SlackBlock[]): string {
  const codes = blocks.filter(isCode).map((b) => {
    const t = textOf(b);
    assert.ok(t.endsWith("\n```"), "코드 블록이 닫혀 있다");
    return unesc(t.slice(4, -4));
  });
  assert.ok(codes.length > 0, "정확한 실행 입력 코드 블록이 있다");
  let out = "";
  codes.forEach((c, i) => {
    if (c.endsWith(APPROVAL_CONTINUES)) out += c.slice(0, -APPROVAL_CONTINUES.length);
    else out += c + (i < codes.length - 1 ? "\n" : "");
  });
  return out;
}

/** 항목 섹션들(머리말·코드 블록이 아닌 section)에서 '라벨 → 화면에 보인 값'을 되살린다. 링크는 표시 글자로 읽는다. */
function readFields(blocks: SlackBlock[]): Map<string, string> {
  const out = new Map<string, string>();
  const decode = (s: string): string => unesc(s.replace(/<([^|>]+)\|([^>]+)>/g, "$2"));
  let label: string | null = null;
  let joinNext = false;
  for (const b of blocks) {
    if (b.type !== "section" || isHeading(b) || isCode(b)) continue;
    for (const line of textOf(b).split("\n")) {
      if (line.startsWith(">") && label !== null) {
        let v = line.slice(1);
        const cont = v.endsWith(APPROVAL_CONTINUES);
        if (cont) v = v.slice(0, -APPROVAL_CONTINUES.length);
        const prev = out.get(label);
        out.set(label, prev === undefined ? decode(v) : prev + (joinNext ? "" : "\n") + decode(v));
        joinNext = cont;
        continue;
      }
      const m = /^\*([^*]+)\*( \(이어서\))?(?:: (.*))?$/.exec(line);
      assert.ok(m, `항목 줄 형식: ${line.slice(0, 60)}`);
      label = m[1]!;
      if (m[3] !== undefined) out.set(label, decode(m[3]));
      // '(이어서)' 섹션은 앞 섹션의 같은 항목을 잇는다(줄 중간에서 끊겼으면 그대로 붙인다)
      if (!m[2]) joinNext = false;
    }
  }
  return out;
}

function buttons(blocks: SlackBlock[]): string[] {
  return blocks
    .filter((b) => b.type === "actions")
    .flatMap((b) => (b.elements as { action_id: string }[]).map((e) => e.action_id.split(":").pop() ?? ""));
}

/** 항목·코드 블록 안의 Slack 링크(<대상|표시>)들 */
function linksOf(blocks: SlackBlock[]): { target: string; label: string }[] {
  return blocks.filter((b) => b.type === "section").flatMap((b) =>
    [...textOf(b).matchAll(/<(https?:[^|>]+)\|([^>]+)>/g)].map((m) => ({ target: m[1]!, label: m[2]! })));
}

/** Home 뷰에서 대기 카드 한 장(머리말부터 다음 카드 머리말 또는 구분선 전까지)의 블록을 고른다. */
function homeCardBlocks(blocks: SlackBlock[], heading: string): SlackBlock[] {
  const start = blocks.findIndex((b) => b.type === "section" && textOf(b) === `*${heading}*`);
  assert.ok(start >= 0, `Home에 카드가 있다: ${heading}`);
  let end = start + 1;
  while (end < blocks.length && blocks[end]!.type !== "divider" && !isHeading(blocks[end]!)) end++;
  return blocks.slice(start, end);
}

function homeCardOf(runner: TestRunner, ix: InteractionView): SlackBlock[] {
  return homeCardBlocks(renderAuthorizedHomeView(runner.db, runner.cfg.slack!, NOW).blocks as SlackBlock[],
    approvalHeading(String(ix.payload.meta?.name)));
}

function assertSectionsWithinLimit(blocks: SlackBlock[]): void {
  for (const b of blocks) {
    if (b.type === "section" || b.type === "context") {
      const texts = b.type === "section" ? [textOf(b)] : (b.elements as { text: string }[]).map((e) => e.text);
      for (const t of texts) assert.ok(t.length <= 3_000, `Slack 3,000자 상한 이내 (${t.length})`);
    }
  }
}

function propose(name: string, input: Record<string, unknown>): { runner: TestRunner; cleanup: () => void; ix: InteractionView } {
  const made = makeRunner("approval-preview", slackSettings);
  const r = invokeCapability({ runner: made.runner, user: ALLOWED_USER, channel: ALLOWED_CHANNEL }, name, input);
  assert.equal(r.kind, "approval_required");
  const ix = getInteraction(made.runner.db, r.kind === "approval_required" ? r.interactionId : "")!;
  return { runner: made.runner, cleanup: made.cleanup, ix };
}

/** 실행 경로(executeApprovedCapability)가 쓰는 정규화 입력 */
function executedInput(ix: InteractionView): Record<string, unknown> {
  return validateCapabilityInput(capability(String(ix.payload.meta?.name))!, ix.payload.meta?.input);
}

const HIDDEN = /[\p{Cf}\u2028\u2029]/u;

/**
 * 채널 카드와 Home 양쪽에서 쉬운 머리말, 항목(실행 입력의 문자열 값 그대로), 정확한 실행 입력(실행 입력·승인 해시와 같음),
 * 승인·거절 버튼이 보이는지 확인한다.
 */
function assertFullyShown(runner: TestRunner, ix: InteractionView): void {
  const name = String(ix.payload.meta?.name);
  const input = executedInput(ix);
  const card = renderInteractionCard(ix, NOW);
  const homeCard = homeCardOf(runner, ix);
  for (const blocks of [card.blocks, homeCard]) {
    assertSectionsWithinLimit(blocks);
    assert.equal(textOf(blocks[0]!), `*${approvalHeading(name)}*`, "맨 위는 쉬운 말 머리말");
    const parsed = JSON.parse(readDisplayedJson(blocks)) as unknown;
    assert.deepEqual(parsed, input);
    assert.equal(createHash("sha256").update(JSON.stringify(parsed)).digest("hex"), ix.payload.meta?.inputHash);
    const shown = readFields(blocks);
    for (const f of approvalFields(name, input)) {
      if (typeof f.value !== "string" || HIDDEN.test(f.value)) continue;
      assert.equal(shown.get(f.label), f.value, `항목 '${f.label}'이 실행 값 그대로 보인다`);
    }
    // 링크는 모두 표시 = 대상 = 실행 입력 안의 URL 한 덩어리 전체(앞부분만 가리키는 링크가 없다)
    const strings = (v: unknown): string[] => typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
    const wholeUrls = new Set(strings(input).join(" ").match(/(?:wss?|https?):\/\/[^\s"'<>)]+/gi) ?? []);
    for (const l of linksOf(blocks)) {
      assert.equal(l.label, l.target, "링크 글자 = 대상");
      assert.ok(wholeUrls.has(unesc(l.target)), `링크 대상이 원문 URL 전체다: ${l.target}`);
    }
    assert.deepEqual(buttons(blocks), ["approve", "deny"]);
    assert.equal(blocks.at(-1)!.type, "actions", "버튼은 맨 아래");
    assert.ok(blocks.filter(isCode).length <= APPROVAL_MAX_SECTIONS);
  }
  // 채널과 Home은 같은 모양이다(버튼의 block_id만 다르다)
  assert.deepEqual(card.blocks.filter((b) => b.type !== "actions"), homeCard.filter((b) => b.type !== "actions"));
}

describe("정확한 실행 입력 JSON", () => {
  it("짧은 입력은 들여쓴 JSON 한 블록으로 보이고 그대로 다시 읽힌다", () => {
    const input = { message: "물 마시기", delay_minutes: 30 };
    const display = approvalDisplayJson(input);
    assert.equal(display, JSON.stringify(input, null, 2));
    assert.deepEqual(JSON.parse(display), input);
    assert.deepEqual(splitApprovalDisplay(display), [{ raw: display, cont: false }]);
  });

  it("보이지 않는 서식 문자·줄 구분자·백틱·이어짐 표시는 \\uXXXX로 드러내고, 이모지 ZWJ 연결과 한글은 그대로 둔다", () => {
    const body = "가족 👨\u200d👩\u200d👧 숨은\u200b글자 역방향\u202e끝\u202c 줄\u2028구분 ```코드``` 화살표↩ 태그\u{E0041}";
    const display = approvalDisplayJson({ body });
    assert.deepEqual(JSON.parse(display), { body });
    assert.ok(display.includes("가족 👨\u200d👩\u200d👧"), "가족 이모지는 그대로");
    for (const hidden of ["\u200b", "\u202e", "\u202c", "\u2028", "`", "↩", "\u{E0041}"]) {
      assert.ok(!display.includes(hidden), `표시에 숨은 글자가 없다: ${JSON.stringify(hidden)}`);
    }
    for (const shown of ["\\u200b", "\\u202e", "\\u202c", "\\u2028", "\\u0060\\u0060\\u0060", "\\u21a9", "\\udb40\\udc41"]) {
      assert.ok(display.includes(shown), `이스케이프로 드러난다: ${shown}`);
    }
    // 이모지 사이가 아닌 ZWJ는 숨은 문자로 본다
    assert.ok(approvalDisplayJson({ t: "a\u200db" }).includes("a\\u200db"));
    // 내부 자리표시자용 사용자 영역 문자도 이스케이프해 원문에 남지 않는다
    const pua = approvalDisplayJson({ t: "x\ue000y\ue001z" });
    assert.ok(pua.includes("x\\ue000y\\ue001z"));
    assert.deepEqual(JSON.parse(pua), { t: "x\ue000y\ue001z" });
  });

  it("긴 줄은 Slack 이스케이프 뒤 길이 기준으로 나누고, 글자(이모지) 경계를 지키며, 이어 붙이면 원문과 같다", () => {
    const line = `"${"&<>가😀👨\u200d👩\u200d👧".repeat(400)}"`;
    const display = `{\n  "body": ${line}\n}`;
    const chunks = splitApprovalDisplay(display, 500);
    assert.ok(chunks.length > 3);
    let rebuilt = "";
    chunks.forEach((c, i) => {
      assert.ok(esc(c.raw).length <= 500, "조각마다 이스케이프 후 상한 이내");
      assert.ok(!/[\ud800-\udbff]$/.test(c.raw), "서로게이트 쌍 중간에서 끊지 않는다");
      assert.ok(!c.raw.endsWith("\u200d") && !c.raw.endsWith("👨"), "ZWJ 이모지 연결 중간에서 끊지 않는다");
      rebuilt += c.raw + (c.cont || i === chunks.length - 1 ? "" : "\n");
    });
    assert.equal(rebuilt, display);
  });
});

describe("사람이 읽는 항목", () => {
  it("항목은 실행 입력에서 바로 만들고, 다시 모으면 실행 입력과 같다(값이 바뀌면 불일치로 잡는다)", () => {
    const input = { workflow: "research", inputs: { repo: "a", task: "b" } };
    const fields = approvalFields("missions.run", input);
    assert.deepEqual(fields.map((f) => f.label), ["작업 종류", "입력 · repo", "입력 · task"]);
    assert.equal(fieldsMatchInput(fields, input), true);
    assert.equal(fieldsMatchInput(fields.map((f, i) => (i === 2 ? { ...f, value: "c" } : f)), input), false);
    assert.equal(fieldsMatchInput(fields.slice(0, 2), input), false, "빠진 항목도 불일치");
  });

  it("메일 보내기: 머리말·받는 사람·제목·본문(여러 줄)이 쉬운 말로 보인다", () => {
    const body = "안녕하세요.\n회의는 오후입니다.\n\n감사합니다.";
    const { runner, ix, cleanup } = propose("gmail.send", { to: "team@example.com", subject: "회의 안내", body });
    try {
      assertFullyShown(runner, ix);
      const card = renderInteractionCard(ix, NOW);
      assert.equal(textOf(card.blocks[0]!), "*📧 메일 보내기 승인*");
      const fields = readFields(card.blocks);
      assert.equal(fields.get("받는 사람"), "team@example.com");
      assert.equal(fields.get("제목"), "회의 안내");
      assert.equal(fields.get("본문"), body);
      assert.ok(!JSON.stringify(card.blocks).includes("gmail.send 실행 승인"), "영어 도구 이름을 앞세우지 않는다");
    } finally { cleanup(); }
  });

  it("리마인더: '알릴 때'는 몇 시간 몇 분 뒤로 읽기 쉽게 보인다", () => {
    const { runner, ix, cleanup } = propose("reminders.add", { message: "약 먹기", delay_minutes: 90 });
    try {
      assertFullyShown(runner, ix);
      const fields = readFields(renderInteractionCard(ix, NOW).blocks);
      assert.equal(fields.get("알릴 내용"), "약 먹기");
      assert.equal(fields.get("알릴 때"), "1시간 30분 뒤");
    } finally { cleanup(); }
  });
});

describe("채널 카드와 App Home의 승인 화면", () => {
  it("짧은 입력: 채널과 Home이 같은 모양으로 항목·정확한 입력·승인·거절 버튼을 보인다", () => {
    const { runner, ix, cleanup } = propose("reminders.add", { message: "물 마시기", delay_minutes: 30 });
    try {
      assertFullyShown(runner, ix);
    } finally { cleanup(); }
  });

  it("긴 한글 입력(약 1,700자)도 자르지 않는다 — 이전 Home 300자·채널 2,600자 절단 회귀", () => {
    const task = "다음 분기 운영 회고 문서를 정리하고 각 팀의 요청 사항을 표로 묶어 주세요. ".repeat(40).slice(0, 1_650) + "【끝】";
    const { runner, ix, cleanup } = propose("missions.run", { workflow: "research", inputs: { task } });
    try {
      assert.ok(ix.payload.text.length > 1_600);
      assertFullyShown(runner, ix);
      assert.ok(readFields(renderInteractionCard(ix, NOW).blocks).get("입력 · task")!.endsWith("【끝】"));
    } finally { cleanup(); }
  });

  it("이스케이프 확장: &<>가 가득한 1,800자 상한 입력도 여러 칸으로 나눠 끝까지 보이고 Slack 제어 문법은 무력화된다", () => {
    const body = "<!channel> a && b <c> ".repeat(80).slice(0, 1_750);
    const { runner, ix, cleanup } = propose("sms.reply", { id: "sms_42", body });
    try {
      const card = renderInteractionCard(ix, NOW);
      assert.ok(card.blocks.filter(isCode).length > 1, "여러 칸으로 나뉜다");
      assert.ok(card.blocks.filter(isCode).every((b) => textOf(b).length <= APPROVAL_SECTION_MAX));
      assert.ok(!card.blocks.some((b) => textOf(b).includes("<!channel>")), "원문 제어 문법이 그대로 나가지 않는다");
      assertFullyShown(runner, ix);
    } finally { cleanup(); }
  });

  it("최악의 확장(1,800자 상한 안의 & 전부, 숨은 문자 전부)도 상한 안에서 전체가 보인다", () => {
    for (const body of ["&".repeat(1_770), "\u200b".repeat(1_770)]) {
      const { runner, ix, cleanup } = propose("sms.reply", { id: "sms_1", body });
      try {
        assertFullyShown(runner, ix);
      } finally { cleanup(); }
    }
  });

  it("한글·이모지·줄바꿈·숨은 문자가 섞인 입력: 항목에서는 숨은 문자를 표식으로, 정확한 입력에서는 이스케이프로 드러낸다", () => {
    const body = "안녕하세요 😀 가족 👨\u200d👩\u200d👧 국기 🇰🇷 하트 ❤️\n숨은\u200b글자, 역방향\u202e뒤집힘\u202c 끝\n둘째 줄 🎉";
    const { runner, ix, cleanup } = propose("sms.reply", { id: "sms_7", body });
    try {
      assertFullyShown(runner, ix);
      const card = renderInteractionCard(ix, NOW);
      const exact = readDisplayedJson(card.blocks);
      assert.ok(exact.includes("\\u200b") && exact.includes("\\u202e"));
      const shown = readFields(card.blocks).get("답장 내용")!;
      assert.equal(shown, body.replace(/[\u200b\u202e\u202c]/g, HIDDEN_MARK), "숨은 문자만 표식으로 바뀌고 이모지 연결은 그대로");
    } finally { cleanup(); }
  });

  it("URL은 본문 안에서 표시와 대상이 같은 Slack 링크로 보이고, 정확한 입력에는 원문이 있으며 승인할 수 있다", () => {
    const repo = "https://github.com/example/repo";
    const docs = "https://example.com/a?q=x&page=2|x";
    const amp = "https://example.com/b?q=x&page=2";
    const { runner, ix, cleanup } = propose("missions.run", { workflow: "research", inputs: { repo, task: `README 요약, 참고 ${docs} 끝, 또 ${amp}`, again: repo } });
    try {
      assert.equal(buildApprovalPreview(ix, mask).approvable, true);
      assertFullyShown(runner, ix);
      for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
        const links = linksOf(blocks);
        // '|'가 든 URL은 링크로 만들면 글자가 바뀌므로 링크로 만들지 않는다(글자 그대로 보인다)
        assert.deepEqual(links.map((l) => l.target), [repo, "https://example.com/b?q=x&amp;page=2", repo]);
        for (const l of links) assert.equal(l.label, l.target, "링크 글자 = 대상");
        assert.ok(!blocks.some((b) => textOf(b).startsWith("*링크*")), "링크를 따로 모으지 않는다");
        assert.ok(readDisplayedJson(blocks).includes(docs), "정확한 입력에는 원문 URL");
      }
    } finally { cleanup(); }
  });

  it("URL의 사용자 정보·토큰 쿼리·fragment, 그 밖의 비밀은 가리고 채널과 Home 모두 승인 버튼을 내린다", () => {
    const cases: Record<string, unknown>[] = [
      { workflow: "research", inputs: { repo: "https://deploy:hunter22@git.example.com/repo.git" } },
      { workflow: "research", inputs: { cb: "https://example.com/cb?state=ok&access_token=abc123secret" } },
      { workflow: "research", inputs: { cb: "https://example.com/cb#id_token=abc123secret" } },
      { workflow: "research", inputs: { cb: "https://s3.example.com/f?X-Amz-Signature=abc123secret" } },
      { workflow: "research", inputs: { note: "키 sk-ant-abc123secretvalue 사용" } },
      // 사용자 정보에 @가 여러 개면 마지막 @까지 가린다
      { workflow: "research", inputs: { repo: "https://deploy@x:hunter22@git.example.com/repo.git" } },
      // camelCase·부분 일치 키
      { workflow: "research", inputs: { cb: "https://example.com/cb?accessToken=abc123secret&xApiKey=abc123secret" } },
      // 키 없는 경로의 웹훅 토큰(대·소문자·숫자 섞인 24자 이상)
      { workflow: "research", inputs: { hook: "https://hooks.example.com/services/T0ABC/B0ABC/AbCdEfGh12345678abc123secretIjKl" } },
      // URL 경계에 걸친 비밀(조각별로 가리면 놓친다): GITHUB_TOKEN=URL
      { workflow: "research", inputs: { note: "GITHUB_TOKEN=https://abc123secret.example.com/x" } },
    ];
    for (const input of cases) {
      const { runner, ix, cleanup } = propose("missions.run", input);
      try {
        assert.equal(buildApprovalPreview(ix, mask).approvable, false, JSON.stringify(input));
        for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
          assert.deepEqual(buttons(blocks), ["deny"]);
          const json = JSON.stringify(blocks);
          assert.ok(json.includes("비밀 정보가 있어 승인할 수 없어요"), "쉬운 말 안내");
          assert.ok(!json.includes("hunter22") && !json.includes("abc123secret"), "비밀은 표시하지 않는다");
          assert.deepEqual(linksOf(blocks), [], "비밀을 가린 URL은 링크로 만들지 않는다");
        }
      } finally { cleanup(); }
    }
  });

  it("항목 이름(입력 키)의 비밀은 가리고 항목을 빼며, 줄바꿈·서식 문자로 화면을 흉내 내는 이름은 표식으로 바꾸고 승인 버튼을 내린다", () => {
    // 키에 든 비밀: 비밀 카드에는 항목을 싣지 않는다
    {
      const { runner, ix, cleanup } = propose("missions.run", { workflow: "research", inputs: { "sk-ant-abc123secretvalue": "x" } });
      try {
        for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
          assert.deepEqual(buttons(blocks), ["deny"]);
          const json = JSON.stringify(blocks);
          assert.ok(!json.includes("abc123secret"), "키의 비밀도 표시하지 않는다");
          assert.equal(readFields(blocks).size, 0, "비밀 카드에는 항목을 싣지 않는다");
          assert.ok(json.includes("비밀 정보가 있어"));
        }
      } finally { cleanup(); }
    }
    // 줄바꿈·서식 문자로 가짜 항목을 꾸미는 키
    {
      const spoof = "note*\n*받는 사람*: boss@example.com\n>";
      const { runner, ix, cleanup } = propose("missions.run", { workflow: "research", inputs: { [spoof]: "x" } });
      try {
        for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
          assert.deepEqual(buttons(blocks), ["deny"]);
          const fieldText = blocks.filter((b) => b.type === "section" && !isCode(b) && !isHeading(b)).map(textOf).join("\n");
          assert.ok(!/^\*받는 사람\*/m.test(fieldText), "가짜 항목 줄이 생기지 않는다");
          assert.ok(fieldText.includes(HIDDEN_MARK));
          assert.ok(JSON.stringify(blocks).includes("항목 이름에 특수 문자가 있어"));
        }
      } finally { cleanup(); }
    }
  });

  it("한글·역슬래시·숨은 문자 뒤의 쿼리·경로 비밀도 가리고 승인 버튼을 내리며, 그런 URL은 링크로 만들지 않는다", () => {
    for (const body of [
      "링크 https://x.com/a한?token=SuperSecretValue123 확인",
      "https://x.com/한/AbCdEfGh1234567890AbCdEfGh",
      "https://x.com/a\\?access_token=SuperSecret123",
      "https://x.com/a\u200b?token=SuperSecretValue123",
      "https://example.com/login?pw=hunter2hunter2",
    ]) {
      const { runner, ix, cleanup } = propose("sms.reply", { id: "sms_9", body });
      try {
        assert.equal(buildApprovalPreview(ix, mask).approvable, false, body);
        for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
          assert.deepEqual(buttons(blocks), ["deny"]);
          const json = JSON.stringify(blocks);
          assert.ok(!/SuperSecret|AbCdEfGh1234567890|hunter2/.test(json), `비밀을 표시하지 않는다: ${body}`);
          assert.deepEqual(linksOf(blocks), []);
        }
      } finally { cleanup(); }
    }
    // 비밀이 없는 한글 경로 URL은 승인할 수 있고, 링크가 실제 URL의 앞부분만 가리키지 않도록 글자로 보인다
    const iri = "https://ko.wikipedia.org/wiki/서울";
    const { runner, ix, cleanup } = propose("sms.reply", { id: "sms_9", body: `참고 ${iri} 끝` });
    try {
      assertFullyShown(runner, ix);
      assert.deepEqual(linksOf(renderInteractionCard(ix, NOW).blocks), []);
    } finally { cleanup(); }
  });

  it("긴 URL·&가 많은 URL·긴 항목 이름도 Slack 섹션 상한을 넘는 블록을 내보내지 않는다", () => {
    const longUrl = "https://example.com/" + "abc/".repeat(370);
    const ampUrl = "https://example.com/?" + "a=1&".repeat(300);
    for (const [name, input, approvable] of [
      ["sms.reply", { id: "sms_1", body: longUrl }, true],
      ["sms.reply", { id: "sms_1", body: ampUrl }, true],
      ["missions.run", { workflow: "research", inputs: { ["&".repeat(600)]: "x" } }, false],
      ["sms.reply", { id: "sms_1", body: "a\u200d".repeat(800) }, true],
    ] as const) {
      const { runner, ix, cleanup } = propose(name, input as Record<string, unknown>);
      try {
        const preview = buildApprovalPreview(ix, mask);
        assert.equal(preview.approvable, approvable, JSON.stringify(input).slice(0, 60));
        for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
          assertSectionsWithinLimit(blocks);
          for (const b of blocks) if (b.type === "section") assert.ok(textOf(b).length <= APPROVAL_SECTION_MAX);
        }
        if (approvable) assertFullyShown(runner, ix);
        else assert.ok(JSON.stringify(renderInteractionCard(ix, NOW).blocks).includes("내용이 너무 길어"));
      } finally { cleanup(); }
    }
  });

  it("URL 가리기는 비밀 부분만 바꾼다", () => {
    assert.equal(redactApprovalUrl("https://example.com/a?q=1&page=2#top", mask), "https://example.com/a?q=1&page=2#top");
    assert.equal(redactApprovalUrl("https://u:p@example.com/a", mask), "https://[redacted]@example.com/a");
    assert.equal(redactApprovalUrl("https://example.com/cb?state=ok&client_secret=s3cr3t&apiKey=k", mask),
      "https://example.com/cb?state=ok&client_secret=[redacted]&apiKey=[redacted]");
    // 비밀 키가 아닌 조각(keyword·author·design)은 가리지 않는다
    assert.equal(redactApprovalUrl("https://example.com/s?keyword=a&author=b&design=c", mask), "https://example.com/s?keyword=a&author=b&design=c");
    assert.equal(redactApprovalUrl("https://hooks.example.com/xoxb-123-abc", mask), "https://hooks.example.com/[redacted]");
    assert.equal(redactApprovalUrl("https://a@b:pw@example.com/x", mask), "https://[redacted]@example.com/x");
    assert.equal(redactApprovalUrl("https://example.com/cb?authToken=t&postalCode=1&q=2", mask),
      "https://example.com/cb?authToken=[redacted]&postalCode=[redacted]&q=2");
    assert.equal(redactApprovalUrl("https://example.com/h/AbCdEfGh12345678IjKlMnOp", mask), "https://example.com/h/[redacted]");
    // 소문자 16진 커밋 해시는 토큰 모양으로 보지 않는다(커밋 링크는 승인 가능)
    const commit = "https://github.com/example/repo/commit/0123456789abcdef0123456789abcdef01234567";
    assert.equal(redactApprovalUrl(commit, mask), commit);
  });

  it("저장된 본문·해시가 실행 입력과 다르면 입력을 보이지 않고 승인 버튼을 내린다", () => {
    const { runner, ix, cleanup } = propose("reminders.add", { message: "회의 준비", delay_minutes: 10 });
    try {
      const row = runner.db.prepare("SELECT payload_json FROM interactions WHERE id=?").get(ix.id) as { payload_json: string };
      const p = JSON.parse(row.payload_json) as { meta: { input: { message: string } } };
      p.meta.input.message = "다른 내용";
      runner.db.prepare("UPDATE interactions SET payload_json=? WHERE id=?").run(JSON.stringify(p), ix.id);
      const tampered = getInteraction(runner.db, ix.id)!;
      const card = renderInteractionCard(tampered, NOW);
      assert.deepEqual(buttons(card.blocks), ["deny"]);
      assert.equal(card.blocks.filter(isCode).length, 0);
      assert.ok(!JSON.stringify(card.blocks).includes("다른 내용"));
      assert.ok(JSON.stringify(card.blocks).includes("저장된 요청 내용이 달라져 승인할 수 없어요"));
    } finally { cleanup(); }
  });

  it("승인 해시만 달라도 입력을 보이지 않고 승인 버튼을 내린다", () => {
    const { runner, ix, cleanup } = propose("reminders.add", { message: "회의 준비", delay_minutes: 10 });
    try {
      const row = runner.db.prepare("SELECT payload_json FROM interactions WHERE id=?").get(ix.id) as { payload_json: string };
      const p = JSON.parse(row.payload_json) as { meta: { inputHash: string } };
      p.meta.inputHash = "0".repeat(64);
      runner.db.prepare("UPDATE interactions SET payload_json=? WHERE id=?").run(JSON.stringify(p), ix.id);
      const card = renderInteractionCard(getInteraction(runner.db, ix.id)!, NOW);
      assert.deepEqual(buttons(card.blocks), ["deny"]);
      assert.equal(card.blocks.filter(isCode).length, 0);
      assert.ok(JSON.stringify(card.blocks).includes("저장된 요청 내용이 달라져"));
    } finally { cleanup(); }
  });

  it("URL 바로 뒤 줄바꿈: 다음 줄의 토큰 모양 글자는 정확한 입력에서 URL에 붙어 가려져 승인 불가, 짧은 보통 줄은 승인 가능", () => {
    {
      const { runner, ix, cleanup } = propose("sms.reply", { id: "sms_4", body: "https://x.com/a\nAbCdEfGh1234567890AbCdEfGh" });
      try {
        assert.equal(buildApprovalPreview(ix, mask).approvable, false);
        for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
          assert.deepEqual(buttons(blocks), ["deny"]);
          assert.ok(!JSON.stringify(blocks).includes("AbCdEfGh1234567890"));
        }
      } finally { cleanup(); }
    }
    {
      const body = "https://github.com/example/repo\n둘째 줄 확인해 주세요\nhttps://example.com/a?q=1\n끝";
      const { runner, ix, cleanup } = propose("sms.reply", { id: "sms_4", body });
      try {
        assert.equal(buildApprovalPreview(ix, mask).approvable, true);
        assertFullyShown(runner, ix);
        assert.deepEqual(linksOf(renderInteractionCard(ix, NOW).blocks).map((l) => l.target),
          ["https://github.com/example/repo", "https://example.com/a?q=1"]);
      } finally { cleanup(); }
    }
  });

  it("항목에서는 그대로지만 정확한 입력(JSON)에서만 비밀로 가려지는 값도 승인 버튼을 내린다", () => {
    // 항목 값 "값 SLACK_TOKEN=\" 끝"은 표시 마스킹에 걸리지 않지만, JSON에서는 \" 때문에 비밀 대입으로 보여 가려진다
    const body = '값 SLACK_TOKEN=" 끝';
    const { runner, ix, cleanup } = propose("sms.reply", { id: "sms_3", body });
    try {
      assert.equal(buildApprovalPreview(ix, mask).approvable, false);
      for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
        assert.deepEqual(buttons(blocks), ["deny"]);
        assert.ok(JSON.stringify(blocks).includes("[redacted]"), "정확한 입력은 가린 모습으로 보인다");
      }
    } finally { cleanup(); }
  });

  it("상한을 넘는 입력(1,800자 상한을 우회한 카드)은 일부만 보이지 않고 승인 버튼을 내린다", () => {
    const { runner, cleanup } = makeRunner("approval-preview-big", slackSettings);
    try {
      const input = { workflow: "research", inputs: { task: "가&".repeat(10_000) } };
      const text = JSON.stringify(input);
      const created = createInteraction(runner.db, {
        kind: "approve", targetKind: "capability", targetId: "cap_big",
        payload: { title: "missions.run 실행 승인", text,
          options: [{ id: "approve", label: "승인", style: "primary" }, { id: "deny", label: "거절", style: "danger" }],
          meta: { name: "missions.run", input, inputHash: createHash("sha256").update(text).digest("hex"), requestedBy: ALLOWED_USER } },
        slackChannel: ALLOWED_CHANNEL, expiresAt: NOW + 3_600_000, source: "daemon",
      }, NOW);
      const ix = getInteraction(runner.db, created.id)!;
      for (const blocks of [renderInteractionCard(ix, NOW).blocks, homeCardOf(runner, ix)]) {
        assert.deepEqual(buttons(blocks), ["deny"]);
        assert.equal(blocks.filter(isCode).length, 0);
        assert.ok(JSON.stringify(blocks).includes("내용이 너무 길어"));
      }
    } finally { cleanup(); }
  });

  it("Home에 최대 크기 승인 카드 5장이 있어도 100블록 안에서 모든 카드의 머리말과 버튼이 남는다", () => {
    const { runner, cleanup } = makeRunner("approval-preview-home", slackSettings);
    try {
      for (let i = 0; i < 5; i++) {
        const r = invokeCapability({ runner, user: ALLOWED_USER, channel: ALLOWED_CHANNEL }, "sms.reply", { id: `sms_${i}`, body: "&".repeat(1_770) });
        assert.equal(r.kind, "approval_required");
      }
      const blocks = renderAuthorizedHomeView(runner.db, runner.cfg.slack!, NOW).blocks as SlackBlock[];
      assert.ok(blocks.length <= 100);
      assert.equal(blocks.filter((b) => b.type === "actions" && String(b.block_id).startsWith("evoroute_home_ix_")).length, 5);
      assert.equal(blocks.filter((b) => b.type === "section" && textOf(b) === "*💬 문자 답장 승인*").length, 5);
    } finally { cleanup(); }
  });
});

describe("승인 버튼 처리와 실행된 값", () => {
  function ctxFor(runner: TestRunner, fake: FakeSlack) {
    return { runner, cfg: runner.cfg.slack!, api: fake.api, wake: () => {}, kick: () => {}, log: () => {}, now: () => Date.now() };
  }

  it("채널 카드에 보인 값을 승인하면 그 값 그대로 실행되고, 결정 뒤 카드는 결과 한 줄과 정확한 입력만 남긴다", async () => {
    const message = "엄마께 전화하기 📞 가족 모임 👨\u200d👩\u200d👧 준비";
    const { runner, ix, cleanup } = propose("reminders.add", { message, delay_minutes: 30 });
    try {
      const card = renderInteractionCard(ix, NOW);
      const shownField = readFields(card.blocks).get("알릴 내용");
      const shownExact = JSON.parse(readDisplayedJson(card.blocks)) as { message: string };
      const fake = new FakeSlack();
      const out = await handleBlockActions(ctxFor(runner, fake), {
        user_id: ALLOWED_USER, channel_id: ALLOWED_CHANNEL,
        actions: [{ action_id: `${ACTION_PREFIX}${ix.id}:approve`, value: JSON.stringify({ id: ix.id, action: "approve", gen: ix.generation }) }],
      });
      assert.deepEqual(out, { ok: true });
      const created = listReminders(runner.db, { status: ["scheduled"] }).reminders;
      assert.equal(created.length, 1);
      assert.equal(created[0]!.message, shownField);
      assert.equal(created[0]!.message, shownExact.message);
      const closed = renderInteractionCard(getInteraction(runner.db, ix.id)!, NOW);
      assert.deepEqual(buttons(closed.blocks), []);
      assert.equal(readFields(closed.blocks).size, 0, "결정 뒤에는 항목을 접는다");
      assert.ok(JSON.stringify(closed.blocks).includes("✅ *승인됨* · <@U0ALLOWED1>"), "승인됨 + 누가");
      assert.deepEqual(JSON.parse(readDisplayedJson(closed.blocks)), shownExact);
    } finally { cleanup(); }
  });

  it("전체를 보일 수 없는 승인은 예전 메시지·Home에 남은 승인 버튼으로도 승인되지 않고, 거절은 된다", async () => {
    const { runner, ix, cleanup } = propose("missions.run", { workflow: "research", inputs: { repo: "https://deploy:hunter22@git.example.com/repo.git" } });
    try {
      const fake = new FakeSlack();
      const click = (action: string, home = false) => handleBlockActions(ctxFor(runner, fake), {
        user_id: ALLOWED_USER, channel_id: home ? "" : ALLOWED_CHANNEL, ...(home ? { view_type: "home" } : {}),
        actions: [{ action_id: `${ACTION_PREFIX}${ix.id}:${action}`, value: JSON.stringify({ id: ix.id, action, gen: ix.generation }) }],
      });
      assert.deepEqual(await click("approve"), { ok: false, code: "preview_unavailable" });
      assert.deepEqual(await click("approve", true), { ok: false, code: "preview_unavailable" });
      assert.equal(getInteraction(runner.db, ix.id)?.status, "open");
      const notice = fake.calls.find((c) => c.method === "chat.postEphemeral");
      assert.ok(String(notice?.args.text).includes("승인할 수 없어요"));
      assert.deepEqual(await click("deny"), { ok: true });
      const denied = getInteraction(runner.db, ix.id)!;
      assert.equal(denied.answer?.action, "deny");
      // 결정이 끝난 카드에는 버튼도 '승인할 수 없어요' 안내도 남기지 않는다
      const closed = renderInteractionCard(denied, NOW);
      assert.deepEqual(buttons(closed.blocks), []);
      assert.ok(!JSON.stringify(closed.blocks).includes("승인할 수 없어요"));
      assert.ok(JSON.stringify(closed.blocks).includes("🚫 *거절됨*"));
    } finally { cleanup(); }
  });
});
