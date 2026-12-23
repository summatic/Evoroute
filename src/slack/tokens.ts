import { execSecurity, type SecurityExec, vault } from "../security/vault.js";

/**
 * Slack 토큰 읽기(설계 9.1). 토큰은 macOS 로그인 키체인에만 둔다: 설정 파일·환경변수·인자로는 받지 않는다.
 *
 *   security find-generic-password -s evoroute-slack -a app-token -w   # xapp-…
 *   security find-generic-password -s evoroute-slack -a bot-token -w   # xoxb-…
 *
 * 키체인 접근 구현은 공용 금고(src/security/vault.ts)를 재사용한다.
 * 표준출력은 메모리로만 받는다. 오류 문구에는 표준출력을 넣지 않는다(값이 틀린 모양이어도 접두어만 말한다).
 * 키체인이 없는 OS에서는 읽지 않고 unsupported로 돌려준다. 그때 데몬은 Slack 없이 돈다.
 */

export const KEYCHAIN_SERVICE = "evoroute-slack";
export const KEYCHAIN_ACCOUNTS = { app: "app-token", bot: "bot-token" } as const;

export interface SlackTokens {
  appToken: string;
  botToken: string;
}

export type TokenResult =
  | { ok: true; tokens: SlackTokens }
  | { ok: false; code: "unsupported" | "missing" | "empty" | "malformed" | "error"; account?: string; message: string };

export { execSecurity, type SecurityExec };

const PREFIX = { app: "xapp-", bot: "xoxb-" } as const;

export async function readSlackTokens(o: { platform?: NodeJS.Platform; exec?: SecurityExec; service?: string } = {}): Promise<TokenResult> {
  const platform = o.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, code: "unsupported", message: `Slack 토큰은 macOS 키체인에서만 읽습니다(지금 OS: ${platform}). Slack 연동 없이 계속합니다` };
  }
  const exec = o.exec ?? execSecurity;
  const service = o.service ?? KEYCHAIN_SERVICE;
  const out: Partial<Record<"app" | "bot", string>> = {};
  for (const kind of ["app", "bot"] as const) {
    const account = KEYCHAIN_ACCOUNTS[kind];
    const res = await vault.get(service, account, { platform, exec });
    if (!res.ok) {
      const code = res.code === "invalid" ? "error" : res.code;
      return { ok: false, code, account, message: res.message };
    }
    const value = res.value;
    if (!value.startsWith(PREFIX[kind]) || /\s/.test(value)) {
      return { ok: false, code: "malformed", account, message: `키체인의 ${service}/${account} 값이 ${PREFIX[kind]}로 시작하는 토큰이 아닙니다` };
    }
    out[kind] = value;
  }
  return { ok: true, tokens: { appToken: out.app!, botToken: out.bot! } };
}
