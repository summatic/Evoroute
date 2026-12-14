import { redactOpsText } from "../ops/redact.js";

/**
 * 공용 외부 입력(ingress) 마스킹·OTP 선차단(v1.3 Stage 0).
 *
 * iMessage/SMS·Slack·Gmail·Calendar·음성(STT)·이어달리기 메모 등 외부/비신뢰 입력이
 * 저장소·로그·LLM 프롬프트로 넘어가기 전에 공통으로 거치는 보안 경계다.
 *
 *  1. OTP·2FA·금융 민감 정보 탐지(`isSensitive`): 인증번호·보안코드·OTP·승인번호·결제코드·verification code 등과
 *     4~8자리 코드가 함께 있거나, [Web발신] 은행·카드의 인증·승인·입출금 통지면 민감 입력으로 본다.
 *  2. 선(先)마스킹 후(後)절단 불변식: 본문 전체로 민감 여부를 판정하고 코드·숫자·비밀·토큰·URL을 먼저 가린 뒤
 *     길이를 자른다(잘린 경계에 걸린 코드 조각이 원문으로 새지 않게).
 *  3. 프롬프트 주입 구분자 중화(`sanitizeForPrompt`): `<untrusted...>` 태그 제거, 꺾쇠·템플릿 표기 무력화.
 */

/** 기본 저장 본문 상한(글자) */
export const INGRESS_BODY_MAX = 4_000;
export const BODY_MAX = INGRESS_BODY_MAX;

const OTP_WORDS = new RegExp(
  [
    "인증\\s*번호", "인증\\s*코드", "인증", "보안\\s*코드", "확인\\s*코드", "승인\\s*번호", "결제\\s*코드", "일회용", "비밀\\s*번호", "본인\\s*확인",
    "\\bOTP\\b", "\\b2FA\\b", "\\bMFA\\b", "\\bPIN\\b", "verification", "verify", "security\\s*code", "log\\s*-?in\\s*code", "sign\\s*-?in\\s*code", "auth(?:entication)?\\s*code",
    "one[\\s-]*time", "passcode", "\\bcodes?\\b",
  ].join("|"),
  "i",
);

/**
 * 4~8자리 코드(앞뒤가 숫자·금액 표기가 아니고 단위가 붙지 않음), 123-456·123 456 모양, G-123456 모양,
 * 영문·숫자가 섞인 4~10자 코드(A1B2C3·7KX9Q2). 검사는 detectionText()로 정규화한 글에 한다.
 */
const OTP_CODE = new RegExp(
  [
    "(?<![\\d,]|\\d\\.)\\d{4,8}(?![\\d,]|\\.\\d|\\s*(?:년|원|명|개|건|호|층|km|kg))",
    "(?<!\\d)\\d{3}[\\s-]\\d{3}(?!\\d)",
    "\\b[A-Z]{1,3}-\\d{4,8}\\b",
    // 시각·서수(10am·21st)는 코드로 보지 않는다
    "(?<![A-Za-z0-9])(?!\\d+(?:[aApP][mM]|st|nd|rd|th)(?![A-Za-z0-9]))(?=[A-Za-z0-9]*\\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{4,10}(?![A-Za-z0-9])",
  ].join("|"),
);

const WEB_SENDER = /\[\s*(?:web|웹)\s*발신\s*\]/i;
const FIN_ISSUER = /(은행|뱅크|카드|페이|증권|저축|금고|농협|수협|신협|국민|신한|우리|하나|기업|토스|카카오|bank|card)/i;
const FIN_ACTION = /(인증|승인|입금|출금|이체|결제|잔액|송금|해외\s*사용|일시불|할부)/;

/**
 * 검사용 정규화: NFKC(전각 숫자·영문 → ASCII)에 더해 NFKC가 바꾸지 않는 다른 문자 체계의 십진 숫자(아라비아·데바나가리 등)도
 * 숫자로 본다(값은 상관없어 0으로 둔다). 탐지와 가리기가 같은 숫자 정의를 쓰게 하려는 것이다.
 */
function detectionText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/(?![0-9])\p{Nd}/gu, "0")
    .replace(/(?![A-Za-z])[\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}]/gu, (c) => (/\p{L}/u.test(c) ? "A" : c));
}

/**
 * 코드에 쓰이는 글자(탐지의 [A-Za-z]와 같은 범위: 라틴·그리스·키릴 문자)와 숫자(\p{Nd}, 탐지의 [0-9]와 같은 범위).
 * 가리기는 룩어라운드 없는 "최대 연속 구간" 정규식으로 토막을 찾고 판정은 콜백에서 한다: 입력 길이에 선형이다(ReDoS 방지).
 */
const CODE_RUN = /(?:[\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}\p{Nd}-])+/gu;
const CODE_LETTER = /(?=\p{L})[\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}]/u;
const DIGIT = /\p{Nd}/u;
const DIGIT_RUN = /[\p{Nd}\s.,-]+/gu;

/** 글자·숫자가 섞인 4자 이상 토막(하이픈으로 이어진 것 포함)을 가린다 */
function maskAlnumRuns(text: string): string {
  return text.replace(CODE_RUN, (run) => {
    const chars = Array.from(run.replace(/-/g, ""));
    return chars.length >= 4 && chars.some((c) => DIGIT.test(c)) && chars.some((c) => CODE_LETTER.test(c)) ? "***" : run;
  });
}

/** 숫자 3자리 이상인 묶음(사이의 공백·.·,·- 포함)을 가린다. 앞뒤의 공백·구두점은 그대로 둔다 */
function maskDigitRuns(text: string): string {
  return text.replace(DIGIT_RUN, (run) => {
    const chars = Array.from(run);
    const first = chars.findIndex((c) => DIGIT.test(c));
    if (first < 0) return run;
    let last = chars.length - 1;
    while (!DIGIT.test(chars[last]!)) last--;
    const inner = chars.slice(first, last + 1);
    if (inner.filter((c) => DIGIT.test(c)).length < 3) return run;
    return `${chars.slice(0, first).join("")}***${chars.slice(last + 1).join("")}`;
  });
}

/** 가린 뒤에도 코드 모양이 남으면(탐지·가리기 정의가 어긋난 경우) 본문 전체를 이 글로 바꾼다 */
export const MASKED_ALL = "[인증·금융 민감 문자: 본문을 가렸습니다]";

/** OTP·2FA·금융 민감 입력인가. 자르기 전에 본문 전체로 판단한다 */
export function isSensitive(text: string): boolean {
  const t = detectionText(text);
  if (OTP_WORDS.test(t) && OTP_CODE.test(t)) return true;
  if (WEB_SENDER.test(t) && FIN_ISSUER.test(t) && FIN_ACTION.test(t)) return true;
  return false;
}

/**
 * 숫자·코드를 가린다. 영문(라틴·그리스·키릴)·숫자가 섞인 4자 이상 토큰과 숫자 3자리 이상인 묶음(사이의 공백·-·.·, 포함)을 `***`로 바꾼다.
 * OTP·금융 민감 입력에만 쓴다(일반 입력의 금액·시간은 그대로 둔다).
 */
export function maskCodes(text: string): string {
  // 탐지와 같은 정규화(NFKC)와 같은 글자 범위로 가린다: 전각·다른 문자 체계의 숫자, 라틴·그리스·키릴 글자가 섞인 코드도 남지 않는다
  // 글자·숫자 섞인 토막을 먼저(ABCD123이 ABCD***로 남지 않게), 그다음 숫자 묶음
  const masked = maskDigitRuns(maskAlnumRuns(text.normalize("NFKC")));
  // 마지막 확인: 탐지 기준으로 코드 모양이 하나라도 남으면 본문 전체를 가린다
  return OTP_CODE.test(detectionText(masked)) ? MASKED_ALL : masked;
}

/**
 * 브리지·데몬 공통: 본문 전체로 민감 여부를 정하고(자르기 전에), 민감하면 전체를 가린 뒤 max 글자로 자른다.
 * 자른 뒤에 검사하면 뒤쪽의 "인증번호" 같은 말이 잘려 앞쪽 코드가 원문으로 나간다.
 */
export function screenText(text: string, max: number): { text: string; sensitive: boolean } {
  const sensitive = isSensitive(text);
  const body = sensitive ? maskCodes(text) : text;
  const chars = Array.from(body);
  return { text: chars.length <= max ? body : chars.slice(0, max).join(""), sensitive };
}

/** 제어 문자(줄바꿈·탭 제외)를 지우고 비밀·토큰·URL을 가린 뒤 글자 수로 자른다(자르기 전에 가린다). */
export function redactBody(text: string, max = INGRESS_BODY_MAX, extraSecrets: readonly string[] = []): string {
  const cleaned = redactOpsText(text, extraSecrets).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n");
  const chars = Array.from(cleaned);
  return chars.length <= max ? cleaned : `${chars.slice(0, max).join("")}…`;
}

/**
 * 워크플로우·프롬프트 입력용 정리. 신뢰할 수 없는 외부 텍스트가 프롬프트의 구분자(<untrusted_message> 등)를 닫거나
 * 새 태그를 열지 못하게 꺾쇠를 전각 꺾쇠로 바꾸고 untrusted 태그 모양은 아예 지운다. 템플릿 표기({{ }})도 끊는다.
 */
export function sanitizeForPrompt(text: string, max = 2_000): string {
  const s = text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    // [^<>]: 닫는 '>' 없이 '<untrusted'가 반복돼도 다음 '<'에서 멈춰 선형이다(ReDoS 방지)
    .replace(/<\s*\/?\s*untrusted[^<>]*>/gi, "[구분자 제거]")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/\{\{/g, "{ {")
    .replace(/\}\}/g, "} }");
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max).join("")}…`;
}

export interface RedactIngressOptions {
  max?: number;
  forPrompt?: boolean;
  extraSecrets?: readonly string[];
}

export interface RedactIngressResult {
  text: string;
  sensitive: boolean;
}

/**
 * 채널 공용 외부 입력 마스킹 파이프라인:
 *  1) 원문 전체로 OTP·2FA·금융 민감 여부 판정 → 민감하면 코드·숫자 선마스킹
 *  2) API 키·토큰·Bearer·URL·제어문자 마스킹(절단 전 적용)
 *  3) 선택적으로 프롬프트 주입 구분자 무력화(`forPrompt: true`)
 */
export function redactIngress(text: string, opts: RedactIngressOptions = {}): RedactIngressResult {
  const max = opts.max ?? INGRESS_BODY_MAX;
  const sensitive = isSensitive(text);
  const preMasked = sensitive ? maskCodes(text) : text;
  const redacted = redactBody(preMasked, max, opts.extraSecrets);
  const final = opts.forPrompt ? sanitizeForPrompt(redacted, max) : redacted;
  return { text: final, sensitive };
}
