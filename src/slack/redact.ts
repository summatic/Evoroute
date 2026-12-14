/**
 * Slack 경계의 비밀 가리기(리뷰 slack 1라운드 막음 1).
 * SDK 경고·오류 문자열, 연결 URL(wss 티켓), 응답 경고에는 토큰이 섞일 수 있다. 로그·이벤트·ACK로 나가는 모든 글은
 * 자르기 전에 이 함수를 거친다: 키체인에서 읽은 두 값을 그대로 찾아 가리고, 토큰 모양(xox?-…, xapp-…)과 URL도 가린다.
 */

const TOKEN_LIKE = /x(?:app|ox[a-z])-[A-Za-z0-9._-]+/g;
const URL_LIKE = /(?:wss?|https?):\/\/[^\s"'<>)]+/gi;

export type Redactor = (text: string) => string;

export function makeRedactor(secrets: string[] = [], o: { urls?: boolean } = {}): Redactor {
  const exact = secrets.filter((s) => s.length >= 8);
  const stripUrls = o.urls !== false;
  return (text) => {
    let out = text;
    for (const s of exact) out = out.split(s).join("[redacted]");
    out = out.replace(TOKEN_LIKE, "[redacted]");
    return stripUrls ? out.replace(URL_LIKE, "[url]") : out;
  };
}

/** 무엇이 던져졌든(undefined 포함) 한 줄 글로. SDK는 값 없이 reject하기도 한다. */
export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  if (e === undefined || e === null) return "알 수 없는 오류(값 없음)";
  return typeof e === "string" ? e : (() => {
    try {
      return JSON.stringify(e);
    } catch {
      return String(e);
    }
  })();
}
