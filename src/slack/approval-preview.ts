import { createHash, randomBytes } from "node:crypto";
import { capability, TARGET_CAPABILITY, validateCapabilityInput } from "../capabilities/registry.js";
import type { InteractionOption, InteractionView } from "../interactions/types.js";
import { esc } from "./format.js";
import type { SlackBlock } from "./transport.js";

/**
 * 도구 실행 승인 카드의 입력 표시(F01).
 *
 * 채널 카드와 App Home은 이 모듈 하나로 승인 화면을 그린다. 승인자가 한눈에 판단하도록 세 부분으로 나눈다.
 *  1. 머리말: 무엇을 하려는 요청인지 쉬운 말 한 줄(예: "📧 메일 보내기 승인").
 *  2. 항목: 받는 사람·제목·본문처럼 사람이 읽는 라벨과 값. 실행 입력(`validateCapabilityInput(meta.input)`)에서
 *     바로 만들고, 항목을 다시 모은 값이 실행 입력과 같은지 확인한다. 값 안의 http(s) URL은 그 자리에서
 *     표시 글자와 대상이 같은 Slack 링크(<URL|URL>)가 된다. 보이지 않는 문자는 ⟦숨은 문자⟧로 드러낸다.
 *  3. 정확한 실행 입력: 실행에 쓰는 입력 전체를 들여쓴 JSON 코드 블록으로 자르지 않고 보인다.
 *     보이지 않는 서식 문자(\p{Cf}), 줄·문단 구분자, 백틱, ↩, 내부 자리표시자 문자(\ue000·\ue001)는
 *     \uXXXX로 바꾼다(여전히 유효한 JSON이고 JSON.parse하면 실행 입력과 같다). 이모지 ZWJ 연결은 그대로 둔다.
 *  - Slack 섹션 상한(3,000자) 안에서 나누고, 줄 중간에서 끊길 때만 "↩ 이어짐"을 단다.
 *  - URL의 사용자 정보(user:pass@), 비밀 모양 키의 쿼리·fragment 값, 토큰 모양 글자, 그 밖의 토큰·비밀은 가린다.
 *  - 전체를 그대로 보일 수 없으면(입력·해시 불일치, 가린 곳이 있음, 항목과 입력 불일치, 길이 상한 초과)
 *    승인 버튼을 내리고 쉬운 말로 이유를 안내한다. 거절 버튼은 남긴다. 버튼 처리기도 같은 판정으로 승인을 막는다.
 */

/** 한 섹션의 mrkdwn 글자 상한(Slack 3,000자보다 여유를 둔다) */
export const APPROVAL_SECTION_MAX = 2_900;
/** 정확한 실행 입력 코드 블록 섹션 수 상한. registry의 1,800자 상한 입력은 최악의 이스케이프 확장에서도 이 안에 든다. */
export const APPROVAL_MAX_SECTIONS = 6;
/** 항목 섹션 수 상한 */
export const APPROVAL_MAX_FIELD_SECTIONS = 6;
/** 줄 중간에서 다음 칸으로 이어질 때 끝에 다는 표시. 정확한 입력 안의 ↩ 글자는 \u21a9로 이스케이프된다. */
export const APPROVAL_CONTINUES = " ↩ 이어짐";
/** 항목 값 안의 보이지 않는 문자 표식 */
export const HIDDEN_MARK = "⟦숨은 문자⟧";

const FENCE_OPEN = "```\n";
const FENCE_CLOSE = "\n```";
const CONTENT_MAX = APPROVAL_SECTION_MAX - FENCE_OPEN.length - FENCE_CLOSE.length - APPROVAL_CONTINUES.length;

const HIDDEN_OR_RESERVED = /[\p{Cf}\u2028\u2029`\u21a9\ue000\ue001]/gu;
const EMOJI_BEFORE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f]$/u;
const EMOJI_AFTER = /^\p{Extended_Pictographic}/u;
/** 항목 값에서 ⟦숨은 문자⟧로 드러낼 문자(줄바꿈·탭 제외 제어 문자, 서식 문자, 줄·문단 구분자) */
const HIDDEN_IN_VALUE = /[\p{Cf}\u2028\u2029\x00-\x08\x0b-\x1f\x7f]/gu;
const ZWJ = "\u200d";
/** 항목 이름(입력 키)에 있으면 화면 모양을 흉내 낼 수 있는 문자: 제어·서식 문자(줄바꿈 포함)와 Slack 서식 기호 */
const ODD_IN_LABEL = /[\p{Cc}\p{Cf}\u2028\u2029*`~]/gu;
/**
 * URL. Slack 마스킹(redact.ts URL_LIKE)과 같은 범위(공백·따옴표·꺾쇠·닫는 괄호 전까지)로 잡아
 * 한글·역슬래시 뒤의 경로·쿼리까지 비밀 검사를 건다. 링크는 그 전체가 ASCII URL 글자일 때만 만든다(LINKABLE_URL).
 */
const URL_IN_TEXT = /(?:wss?|https?):\/\/[^\s"'<>)]+/gi;
/** 링크로 만들 수 있는 URL: 전체가 ASCII URL 글자이고 '|'가 없다(링크로 만들어도 글자가 바뀌지 않는다) */
const LINKABLE_URL = /^https?:\/\/[!#-&(*-;=?-\[\]-{}~]+$/i;
/** 링크 하나(<URL|URL>)의 최대 길이. 넘으면 글자로 보여 섹션 안에서 나눌 수 있게 한다. */
const LINK_ATOM_MAX = 1_200;
/** 항목 이름의 최대 표시 길이(이스케이프 뒤). 넘으면 줄여 보이고 승인 버튼을 내린다. */
const LABEL_MAX = 200;
/** 값을 가릴 쿼리·fragment 키 조각(camelCase·구분자로 나눈 소문자 조각) */
const SECRET_PARAM_PARTS = new Set([
  "token", "key", "apikey", "secret", "code", "signature", "sig", "password", "passwd", "pwd", "pass", "pw",
  "auth", "authorization", "credential", "credentials", "session", "sessionid", "otp", "jwt", "accesstoken", "refreshtoken",
]);
/** 키 어디에 있어도 비밀로 보는 강한 단어(부분 일치) */
const SECRET_PARAM_WORDS = ["token", "secret", "passw", "signature", "credential", "apikey", "privatekey", "accesskey", "sessionid"];
/** 키와 관계없이 비밀로 보는 토큰 모양: 24자 이상이고 대문자·소문자·숫자가 모두 섞인 연속 글자(웹훅 토큰·JWT 조각 등) */
const TOKEN_RUN = /[A-Za-z0-9_-]{24,}/g;

const REASON = {
  invalid: "요청 형식이 올바르지 않아 승인할 수 없어요. 거절해 주세요.",
  mismatch: "저장된 요청 내용이 달라져 승인할 수 없어요. 거절해 주세요.",
  secret: "비밀 정보가 있어 승인할 수 없어요. 거절한 뒤 비밀을 빼고 다시 요청해 주세요.",
  oddLabel: "항목 이름에 특수 문자가 있어 승인할 수 없어요. 거절한 뒤 다시 요청해 주세요.",
  tooLong: "내용이 너무 길어 다 보여 드릴 수 없어서 승인할 수 없어요. 거절한 뒤 짧게 나눠 다시 요청해 주세요.",
} as const;

/** 도구별 머리말과 항목 라벨(라벨 순서대로 보이고, 목록에 없는 입력은 키 이름으로 뒤에 붙는다) */
const TOOL_VIEWS: Record<string, { heading: string; labels: Record<string, string> }> = {
  "missions.run": { heading: "🚀 작업 실행 승인", labels: { workflow: "작업 종류", inputs: "입력" } },
  "missions.cancel": { heading: "🛑 작업 취소 승인", labels: { id: "취소할 작업" } },
  "sms.reply": { heading: "💬 문자 답장 승인", labels: { id: "답장할 문자", body: "답장 내용" } },
  "reminders.add": { heading: "⏰ 리마인더 만들기 승인", labels: { message: "알릴 내용", fire_at: "알릴 시각", delay_minutes: "알릴 때" } },
  "reminders.cancel": { heading: "⏰ 리마인더 취소 승인", labels: { id: "취소할 리마인더" } },
  "calendar.create": { heading: "📅 일정 만들기 승인", labels: { summary: "제목", start: "시작", end: "끝", description: "설명" } },
  "gmail.send": { heading: "📧 메일 보내기 승인", labels: { to: "받는 사람", subject: "제목", body: "본문" } },
  "memory.propose": { heading: "🧠 메모 기록 승인", labels: { file: "파일", text: "추가할 내용" } },
};

export interface ApprovalField {
  label: string;
  /** 실행 입력 안의 위치(최상위 키, 하위 객체면 [키, 하위 키]) */
  path: string[];
  /** 실행 입력의 값 그대로 */
  value: unknown;
}

export interface ApprovalPreview {
  /** 도구 이름(meta.name), 알 수 없으면 빈 문자열 */
  name: string;
  /** 쉬운 말 머리말(이스케이프 전 평문) */
  heading: string;
  /** 승인 버튼을 보여도 되는가(입력 전체를 그대로 보일 수 있는가) */
  approvable: boolean;
  /** approvable=false일 때 승인자에게 보일 이유(이스케이프 전 평문) */
  reason: string | null;
  /** 정확한 실행 입력 JSON 전체(Slack 이스케이프 전). 표시하지 못하면 빈 문자열 */
  display: string;
  /** 항목 섹션들(열린 카드에만 보인다) */
  fieldBlocks: SlackBlock[];
  /** '정확한 실행 입력' 제목 context + 코드 블록 섹션들 */
  exactBlocks: SlackBlock[];
  /** approvable=false일 때 열린 카드에 붙이는 이유 안내 context. 결정이 끝난 카드에는 붙이지 않는다. */
  notice: SlackBlock | null;
}

export function isCapabilityApproval(ix: Pick<InteractionView, "target_kind">): boolean {
  return ix.target_kind === TARGET_CAPABILITY;
}

export function approvalHeading(name: string): string {
  return TOOL_VIEWS[name]?.heading ?? `🔧 ${name || "도구"} 실행 승인`;
}

function unicodeEscape(ch: string): string {
  let out = "";
  for (let i = 0; i < ch.length; i++) out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, "0")}`;
  return out;
}

/** 실행 입력을 '정확한 실행 입력' JSON으로 바꾼다. JSON.parse(결과)는 input과 같다. */
export function approvalDisplayJson(input: unknown): string {
  const pretty = JSON.stringify(input, null, 2);
  return pretty.replace(HIDDEN_OR_RESERVED, (ch: string, offset: number, all: string) => {
    if (ch === ZWJ && EMOJI_BEFORE.test(all.slice(Math.max(0, offset - 2), offset)) &&
      EMOJI_AFTER.test(all.slice(offset + 1, offset + 3))) return ch;
    return unicodeEscape(ch);
  });
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 정확한 실행 입력을 섹션 내용 조각으로 나눈다. cont=true면 줄 중간에서 끊겨 다음 조각으로 이어진다. */
export function splitApprovalDisplay(display: string, max = CONTENT_MAX): { raw: string; cont: boolean }[] {
  const chunks: { raw: string; cont: boolean }[] = [];
  let cur = "";
  let curLen = 0;
  let has = false;
  for (const line of display.split("\n")) {
    const lineLen = esc(line).length;
    if (has && curLen + 1 + lineLen <= max) {
      cur += `\n${line}`;
      curLen += 1 + lineLen;
      continue;
    }
    if (has) chunks.push({ raw: cur, cont: false });
    if (lineLen <= max) {
      cur = line;
      curLen = lineLen;
      has = true;
      continue;
    }
    // 한 줄이 섹션보다 길면 글자(grapheme) 경계에서 끊어 이모지·결합 문자가 블록 사이에서 갈라지지 않게 한다.
    cur = "";
    curLen = 0;
    for (const { segment } of segmenter.segment(line)) {
      const segLen = esc(segment).length;
      if (curLen > 0 && curLen + segLen > max) {
        chunks.push({ raw: cur, cont: true });
        cur = "";
        curLen = 0;
      }
      cur += segment;
      curLen += segLen;
    }
    has = true;
  }
  if (has) chunks.push({ raw: cur, cont: false });
  return chunks;
}

function isSecretParam(key: string): boolean {
  let k = key;
  try {
    k = decodeURIComponent(key);
  } catch {
    // 잘못된 퍼센트 인코딩은 원문 키로 본다
  }
  const lower = k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const joined = lower.replace(/[^a-z0-9]+/g, "");
  return lower.split(/[^a-z0-9]+/).some((part) => SECRET_PARAM_PARTS.has(part)) ||
    SECRET_PARAM_PARTS.has(joined) || SECRET_PARAM_WORDS.some((w) => joined.includes(w));
}

function tokenLike(run: string): boolean {
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);
}

/**
 * URL의 비밀 부분을 가린다: 사용자 정보(마지막 @까지), 비밀 모양 키의 쿼리·fragment 값,
 * 키와 관계없는 토큰 모양 연속 글자(경로·쿼리·fragment), 그 밖의 토큰·비밀 모양(mask).
 * 바뀐 것이 없으면 원문을 그대로 돌려준다.
 */
export function redactApprovalUrl(url: string, mask: (s: string) => string): string {
  const scheme = /^[a-z]+:/i.exec(url)?.[0] ?? "";
  let rest = url.slice(scheme.length)
    .replace(/^\/\/[^/?#]*@/, "//[redacted]@")
    .replace(/([?&#;])([^=&#;]+)=([^&#;]*)/g, (m, sep: string, k: string) => (isSecretParam(k) ? `${sep}${k}=[redacted]` : m))
    .replace(TOKEN_RUN, (run) => (tokenLike(run) ? "[redacted]" : run));
  // 스킴을 뗀 나머지에 표시 마스킹을 걸면 URL 전체 가리기 없이 토큰·비밀 모양만 가려진다.
  rest = mask(rest);
  const out = scheme + rest;
  return out === url ? url : out;
}

/**
 * 글을 가린다. 표시 마스킹은 조각이 아니라 전체 글에 한 번 건다(URL 경계에 걸친 비밀도 잡히게).
 * 다만 표시 마스킹은 URL을 통째로 [url]로 바꾸므로, URL은 먼저 무작위 자리표시자로 바꿔 두고
 * URL마다 redactApprovalUrl로 비밀 부분만 가린 뒤 되돌린다. 자리표시자가 가려지면(예: TOKEN=URL) 그 URL은 사라진다.
 * urls는 가린 곳 없이 그대로 보인 http(s) URL이다(링크로 만들어도 되는 것).
 * 원문에 자리표시자 문자(\ue000·\ue001)가 있으면 가린 것으로 본다(정확한 입력에서는 이스케이프되어 보인다).
 */
export function maskApprovalText(text: string, mask: (s: string) => string): { shown: string; urls: string[] } {
  if (/[\ue000\ue001]/.test(text)) {
    return { shown: mask(text.replace(/[\ue000\ue001]/g, "[redacted]")), urls: [] };
  }
  const nonce = randomBytes(8).toString("hex");
  const placeholder = (i: number): string => `\ue000${nonce}n${i}\ue001`;
  const found: string[] = [];
  const withPlaceholders = text.replace(URL_IN_TEXT, (url) => placeholder(found.push(url) - 1));
  const masked = mask(withPlaceholders);
  const urls: string[] = [];
  const back = new RegExp(`\ue000${nonce}n(\\d+)\ue001`, "g");
  const shown = masked.replace(back, (_m, i: string) => {
    const url = found[Number(i)]!;
    const redacted = redactApprovalUrl(url, mask);
    // 링크는 가린 곳이 없고 전체가 ASCII URL 글자일 때만('|'·한글이 들면 글자 그대로 둔다)
    if (redacted === url && LINKABLE_URL.test(url) && !urls.includes(url)) urls.push(url);
    return redacted;
  }).replace(/[\ue000\ue001]/g, "");
  return { shown, urls };
}

/** Slack mrkdwn 링크. 표시 글자를 대상 URL과 같게 둔다(다른 글자로 대상을 감추지 않는다). '|'가 든 URL은 링크로 만들지 않는다. */
function slackLink(url: string): string {
  const safe = esc(url);
  return `<${safe}|${safe}>`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 실행 입력에서 사람이 읽는 항목을 만든다(도구별 라벨 순서, 나머지 키는 뒤에). */
export function approvalFields(name: string, input: Record<string, unknown>): ApprovalField[] {
  const labels = TOOL_VIEWS[name]?.labels ?? {};
  const known = Object.keys(labels).filter((k) => k in input);
  const keys = known.concat(Object.keys(input).filter((k) => !(k in labels)));
  const fields: ApprovalField[] = [];
  for (const key of keys) {
    const label = labels[key] ?? key;
    const value = input[key];
    if (isPlainObject(value) && Object.keys(value).length > 0) {
      for (const [sub, v] of Object.entries(value)) fields.push({ label: `${label} · ${sub}`, path: [key, sub], value: v });
    } else {
      fields.push({ label, path: [key], value });
    }
  }
  return fields;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isPlainObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** 항목을 다시 모은 값이 실행 입력과 같은가(항목 표시가 실행 입력을 빠짐없이, 바꾸지 않고 담았는가) */
export function fieldsMatchInput(fields: readonly ApprovalField[], input: Record<string, unknown>): boolean {
  const rebuilt: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.path.length === 1) rebuilt[f.path[0]!] = f.value;
    else {
      const parent = (rebuilt[f.path[0]!] ??= {}) as Record<string, unknown>;
      parent[f.path[1]!] = f.value;
    }
  }
  return canonical(rebuilt) === canonical(input);
}

function minutesText(n: number): string {
  const h = Math.floor(n / 60);
  const m = n % 60;
  const parts = [h > 0 ? `${h}시간` : "", m > 0 || h === 0 ? `${m}분` : ""].filter(Boolean);
  return `${parts.join(" ")} 뒤`;
}

function isoText(s: string): string {
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d)(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.exec(s);
  return m ? `${m[1]} ${m[2]} (${m[3] === "Z" ? "UTC" : m[3]})` : s;
}

/** 항목 값 한 줄을 mrkdwn 조각(나눌 수 없는 단위)으로 바꾼다: 글자(grapheme)마다 이스케이프, 링크는 한 조각. */
function lineAtoms(line: string, links: ReadonlySet<string>): string[] {
  const atoms: string[] = [];
  const text = (s: string): void => {
    for (const { segment } of segmenter.segment(s)) {
      // 이모지 연결(ZWJ)만 살리고 나머지 보이지 않는 문자는 표식으로 바꾼다
      const emoji = /\p{Extended_Pictographic}/u.test(segment);
      const parts = segment.split(HIDDEN_IN_VALUE);
      const hiddenChars = segment.match(HIDDEN_IN_VALUE) ?? [];
      // 표식은 따로 조각으로 둔다(숨은 문자가 줄줄이 붙은 글자 하나가 섹션보다 커지지 않게)
      let out = esc(parts[0]!);
      hiddenChars.forEach((c, i) => {
        if (emoji && c === ZWJ) {
          out += c + esc(parts[i + 1]!);
          return;
        }
        if (out) atoms.push(out);
        atoms.push(HIDDEN_MARK);
        out = esc(parts[i + 1]!);
      });
      if (out) atoms.push(out);
    }
  };
  let last = 0;
  for (const m of line.matchAll(URL_IN_TEXT)) {
    const at = m.index ?? 0;
    text(line.slice(last, at));
    const link = links.has(m[0]) ? slackLink(m[0]) : null;
    if (link !== null && link.length <= LINK_ATOM_MAX) atoms.push(link);
    else text(m[0]);
    last = at + m[0].length;
  }
  text(line.slice(last));
  return atoms;
}

/** 항목들을 섹션 상한 안의 mrkdwn 섹션들로 그린다. 짧은 한 줄 값은 '라벨: 값', 긴 값은 라벨 아래 인용 블록. */
function renderFields(
  name: string,
  fields: readonly ApprovalField[],
  mask: (s: string) => string,
): { blocks: SlackBlock[]; hidden: boolean; oddLabel: boolean; longLabel: boolean; oversize: boolean } {
  const sections: string[] = [];
  let cur = "";
  let hidden = false;
  let oddLabel = false;
  let longLabel = false;
  const push = (piece: string): void => {
    if (cur && cur.length + 1 + piece.length > APPROVAL_SECTION_MAX) {
      sections.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}\n${piece}` : piece;
  };
  const flush = (): void => {
    if (cur) sections.push(cur);
    cur = "";
  };
  for (const f of fields) {
    // 항목 이름도 값과 같이 가리고, 줄바꿈·서식 문자는 표식으로 바꿔 화면 모양을 흉내 내지 못하게 한다
    const maskedLabel = maskApprovalText(f.label, mask).shown;
    if (maskedLabel !== f.label) hidden = true;
    if (new RegExp(ODD_IN_LABEL.source, "u").test(maskedLabel)) oddLabel = true;
    let labelText = esc(maskedLabel.replace(ODD_IN_LABEL, HIDDEN_MARK));
    if (labelText.length > LABEL_MAX) {
      // 긴 이름은 글자 경계에서 줄여 보이고(이스케이프 중간에서 끊지 않게 원문 글자 단위로) 승인 버튼을 내린다
      longLabel = true;
      let cut = "";
      for (const { segment } of segmenter.segment(maskedLabel.replace(ODD_IN_LABEL, HIDDEN_MARK))) {
        if ((cut + esc(segment)).length > LABEL_MAX) break;
        cut += esc(segment);
      }
      labelText = `${cut}…`;
    }
    const label = `*${labelText}*`;
    const raw = typeof f.value === "string" ? f.value
      : typeof f.value === "number" || typeof f.value === "boolean" ? String(f.value)
      : JSON.stringify(f.value);
    const { shown, urls } = maskApprovalText(raw, mask);
    if (shown !== raw) hidden = true;
    // 숫자·시각은 읽기 쉬운 꼴로(값은 아래 정확한 실행 입력에 그대로 있다)
    if (shown === raw && name === "reminders.add" && f.path[0] === "fire_at" && typeof f.value === "number") {
      push(`${label}: <!date^${Math.floor(f.value / 1000)}^{date_short_pretty} {time}|${esc(new Date(f.value).toISOString())}>`);
      continue;
    }
    if (shown === raw && name === "reminders.add" && f.path[0] === "delay_minutes" && typeof f.value === "number") {
      push(`${label}: ${minutesText(f.value)}`);
      continue;
    }
    if (shown === raw && name === "calendar.create" && (f.path[0] === "start" || f.path[0] === "end") && typeof f.value === "string") {
      push(`${label}: ${esc(isoText(f.value))}`);
      continue;
    }
    if (shown === "") {
      push(`${label}: _(비어 있음)_`);
      continue;
    }
    const links = new Set(urls);
    const lines = shown.split("\n").map((l) => lineAtoms(l, links));
    const oneLine = lines.length === 1 ? lines[0]!.join("") : null;
    if (oneLine !== null && oneLine.length <= 150) {
      push(`${label}: ${oneLine}`);
      continue;
    }
    // 긴 값: 라벨 다음 줄부터 인용 블록(>)으로, 섹션이 넘치면 '(이어서)' 섹션으로 잇는다.
    flush();
    const cont = `${label} (이어서)`;
    cur = label;
    for (const atoms of lines) {
      const line = `>${atoms.join("")}`;
      if (cur.length + 1 + line.length <= APPROVAL_SECTION_MAX) {
        cur += `\n${line}`;
        continue;
      }
      if (cur !== label && cur !== cont && cont.length + 1 + line.length <= APPROVAL_SECTION_MAX) {
        sections.push(cur);
        cur = `${cont}\n${line}`;
        continue;
      }
      // 한 줄이 섹션보다 길면 조각 경계에서 끊고 ↩ 이어짐을 단다.
      let piece = ">";
      for (const atom of atoms) {
        if (piece.length > 1 && cur.length + 1 + piece.length + atom.length + APPROVAL_CONTINUES.length > APPROVAL_SECTION_MAX) {
          sections.push(`${cur}\n${piece}${APPROVAL_CONTINUES}`);
          cur = cont;
          piece = ">";
        }
        piece += atom;
      }
      cur += `\n${piece}`;
    }
    flush();
  }
  flush();
  // 어떤 경우에도 Slack 섹션 상한을 넘는 블록은 내보내지 않는다(넘으면 항목을 빼고 승인 버튼을 내린다)
  const oversize = sections.some((text) => text.length > APPROVAL_SECTION_MAX);
  return { blocks: sections.map((text) => ({ type: "section", text: { type: "mrkdwn", text } })), hidden, oddLabel, longLabel, oversize };
}

function inputHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function noticeBlock(reason: string): SlackBlock {
  return { type: "context", elements: [{ type: "mrkdwn", text: `${reason === REASON.secret ? "🔒" : "⚠️"} ${esc(reason)}` }] };
}

function unavailable(
  name: string,
  reason: string,
  parts: Partial<Pick<ApprovalPreview, "display" | "fieldBlocks" | "exactBlocks">> = {},
): ApprovalPreview {
  return {
    name, heading: approvalHeading(name), approvable: false, reason,
    display: parts.display ?? "", fieldBlocks: parts.fieldBlocks ?? [], exactBlocks: parts.exactBlocks ?? [], notice: noticeBlock(reason),
  };
}

/**
 * 도구 실행 승인 카드의 머리말·항목·정확한 실행 입력 블록과 승인 가능 여부를 만든다.
 * mask는 채널 카드·Home과 같은 Slack 표시 마스킹(combineOpsRedactor)이어야 한다.
 */
/** 블록의 Slack mrkdwn 글(section 본문, context 요소)이 모두 섹션 상한 안인가 */
function blocksWithinLimit(blocks: readonly SlackBlock[]): boolean {
  return blocks.every((b) => {
    const texts = b.type === "section" ? [(b as { text?: { text?: string } }).text?.text ?? ""]
      : b.type === "context" ? ((b.elements ?? []) as { text?: string }[]).map((e) => e.text ?? "") : [];
    return texts.every((t) => t.length <= APPROVAL_SECTION_MAX);
  });
}

/**
 * 도구 실행 승인의 미리보기. 마지막 방어로, 내보낼 블록(항목·정확한 입력·안내) 중 하나라도
 * Slack 상한을 넘으면 입력을 보이지 않고 승인 버튼을 내린다(카드·Home 게시가 깨지지 않게).
 */
export function buildApprovalPreview(ix: InteractionView, mask: (s: string) => string): ApprovalPreview {
  const preview = buildApprovalPreviewUnchecked(ix, mask);
  const all = [...preview.fieldBlocks, ...preview.exactBlocks, ...(preview.notice ? [preview.notice] : [])];
  return blocksWithinLimit(all) ? preview : unavailable(preview.name, REASON.tooLong);
}

function buildApprovalPreviewUnchecked(ix: InteractionView, mask: (s: string) => string): ApprovalPreview {
  const meta = ix.payload.meta ?? {};
  const name = typeof meta.name === "string" ? meta.name : "";
  const def = capability(name);
  if (!def || def.permission !== "write") return unavailable(name, REASON.invalid);
  let input: Record<string, unknown>;
  try {
    input = validateCapabilityInput(def, meta.input);
  } catch {
    return unavailable(name, REASON.invalid);
  }
  const compact = JSON.stringify(input);
  if (compact !== ix.payload.text || meta.inputHash !== inputHash(compact)) return unavailable(name, REASON.mismatch);

  const fields = approvalFields(name, input);
  if (!fieldsMatchInput(fields, input)) return unavailable(name, REASON.mismatch);
  const display = approvalDisplayJson(input);
  const { shown: masked } = maskApprovalText(display, mask);
  const chunks = splitApprovalDisplay(masked);
  const rendered = renderFields(name, fields, mask);
  if (chunks.length > APPROVAL_MAX_SECTIONS || rendered.blocks.length > APPROVAL_MAX_FIELD_SECTIONS) {
    return unavailable(name, REASON.tooLong);
  }
  const split = chunks.some((c) => c.cont);
  const exactBlocks: SlackBlock[] = [
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `🔎 *정확한 실행 입력* · 실제로 실행되는 값 그대로예요${split ? " (길어서 나눈 곳은 ↩ 이어짐으로 표시)" : ""}` }],
    },
  ];
  for (const c of chunks) {
    exactBlocks.push({ type: "section", text: { type: "mrkdwn", text: `${FENCE_OPEN}${esc(c.raw)}${c.cont ? APPROVAL_CONTINUES : ""}${FENCE_CLOSE}` } });
  }
  // 비밀이 있으면 항목은 빼고, 전체를 한 번에 가린 정확한 입력만 보인다(항목별 가리기를 거친 글이 새지 않게)
  if (masked !== display || rendered.hidden) return unavailable(name, REASON.secret, { display: masked, exactBlocks });
  if (rendered.oversize) return unavailable(name, REASON.tooLong, { display, exactBlocks });
  if (rendered.longLabel) return unavailable(name, REASON.tooLong, { display, fieldBlocks: rendered.blocks, exactBlocks });
  if (rendered.oddLabel) return unavailable(name, REASON.oddLabel, { display, fieldBlocks: rendered.blocks, exactBlocks });
  return { name, heading: approvalHeading(name), approvable: true, reason: null, display, fieldBlocks: rendered.blocks, exactBlocks, notice: null };
}

/** 승인 미리보기에 따라 버튼 옵션을 고른다: 표시가 불가능하면 approve를 뺀다. */
export function approvalOptions(options: readonly InteractionOption[], preview: ApprovalPreview | null): InteractionOption[] {
  if (!preview || preview.approvable) return options.slice();
  return options.filter((o) => o.id !== "approve");
}
