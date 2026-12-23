import type { AgentAccounts } from "../config.js";

/** Probe와 tmux 실행에 같은 환경을 사용한다. 셸의 공급자 API 키는 넘기지 않는다. */
export function agentEnvironment(home: string, accounts: AgentAccounts = {}): Record<string, string> {
  return {
    HOME: home,
    // macOS의 Claude Code는 USER가 없으면 키체인에 저장한 로그인을 찾지 못한다.
    ...(process.env.USER ? { USER: process.env.USER } : {}),
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: process.env.LANG && /utf-?8/i.test(process.env.LANG) ? process.env.LANG : "en_US.UTF-8",
    ...accountEnvironment(accounts),
  };
}

/** 설정한 계정 폴더만 넘긴다. 셸에서 물려받은 CLAUDE_CONFIG_DIR·CODEX_HOME은 여기서 보지 않는다. */
export function accountEnvironment(accounts: AgentAccounts): Record<string, string> {
  return {
    ...(accounts.claudeConfigDir ? { CLAUDE_CONFIG_DIR: accounts.claudeConfigDir } : {}),
    ...(accounts.codexHome ? { CODEX_HOME: accounts.codexHome } : {}),
  };
}
