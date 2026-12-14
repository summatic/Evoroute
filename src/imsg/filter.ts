import {
  BODY_MAX,
  isSensitive,
  MASKED_ALL,
  maskCodes,
  redactBody,
  sanitizeForPrompt,
  screenText,
} from "../security/redact-ingress.js";

/**
 * 수신 문자 규칙 필터(mission-8 imsg-bridge). LLM을 부르기 전에, 그리고 저장하기 전에 돈다.
 *
 *  1. OTP·2FA·금융 민감 문자: 공용 `src/security/redact-ingress.ts`로 탐지·마스킹하고 category='otp'로 접는다.
 *     이 문자는 트리아지 워크플로우(LLM)·Slack 알림 어디에도 넘기지 않는다(브리지와 데몬이 각각 한 번씩 적용한다).
 *  2. 광고: (광고)·[광고]·무료수신거부 등 → category='ad'로 조용히 접는다.
 *  3. 단순 통지: 택배·배송·결제 완료·예약 확인·[Web발신] 등 → category='notice'로 조용히 접는다.
 *     연락처에 있는 사람이 보낸 문자는 광고·통지로 접지 않는다(OTP 차단은 예외 없이 적용).
 *
 * 저장 본문(body_redacted)은 비밀·토큰·URL을 가린 글이다(redactOpsText). OTP 문자는 그 위에 숫자·코드를 더 가린다.
 */

export { BODY_MAX, isSensitive, MASKED_ALL, maskCodes, redactBody, sanitizeForPrompt, screenText };

export type RuleCategory = "otp" | "ad" | "notice";

export interface RuleResult {
  /** 규칙으로 접었으면 그 분류, 사람 문자로 보이면 null(트리아지 대상) */
  category: RuleCategory | null;
  /** 저장·전달용 본문(가린 뒤) */
  body: string;
  /** 접은 이유(로그·감사용, 원문은 담지 않는다) */
  reason: string | null;
}

const AD = /(\(\s*광고\s*\)|\[\s*광고\s*\]|［\s*광고\s*］|<\s*광고\s*>|무료\s*수신\s*거부|수신\s*거부|광고\s*수신|\(\s*AD\s*\)|\[\s*AD\s*\]|unsubscribe|opt[\s-]?out)/i;
const NOTICE = new RegExp(
  [
    "택배", "배송", "배달\\s*(?:완료|예정|출발)", "운송장", "송장\\s*번호", "출고", "도착\\s*예정", "주문\\s*(?:접수|완료|취소)", "결제\\s*(?:완료|취소)",
    "예약\\s*(?:확정|완료|확인|취소)", "발송\\s*(?:되었|완료)", "\\[\\s*(?:web|웹)\\s*발신\\s*\\]", "\\[\\s*(?:국외|해외)\\s*발신\\s*\\]", "자동\\s*발송",
    "회신\\s*불가", "발신\\s*전용", "no[\\s-]?reply", "do\\s+not\\s+reply", "delivered", "out\\s+for\\s+delivery", "tracking\\s+number",
  ].join("|"),
  "i",
);

/** 규칙 분류. known이면(연락처에 있는 발신자) 광고·통지로 접지 않는다. */
export function classifyByRules(text: string, o: { known?: boolean } = {}): RuleResult {
  // 마스킹을 먼저(본문 전체에) 하고 나서 가리고 자른다: 잘린 경계에 걸린 코드 조각도 남지 않는다
  if (isSensitive(text)) return { category: "otp", body: redactBody(maskCodes(text)), reason: "otp_or_financial" };
  const body = redactBody(text);
  if (!o.known) {
    if (AD.test(text.normalize("NFKC"))) return { category: "ad", body, reason: "ad_pattern" };
    if (NOTICE.test(text.normalize("NFKC"))) return { category: "notice", body, reason: "notice_pattern" };
  }
  return { category: null, body, reason: null };
}

const QUESTION = /([?？]|나요|까요|ㄹ까|할래|될까|되나|주세요|줄래|부탁|확인\s*(?:해|좀|부탁)|가능(?:해|할|한가|하신)|언제|어디|몇\s*시|연락\s*(?:줘|주|부탁)|전화\s*(?:줘|주|부탁)|please|can you|could you|when|where)/i;

/** 규칙 기반 폴백 트리아지(워크플로우 미등록·실패 시): 답이 필요한 말투인가 */
export function looksLikeRequest(text: string): boolean {
  return QUESTION.test(text);
}
