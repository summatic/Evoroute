/** Probe와 tmux 실행에 같은 환경을 사용한다. 셸의 공급자 API 키는 넘기지 않는다. */
export function agentEnvironment(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: process.env.LANG && /utf-?8/i.test(process.env.LANG) ? process.env.LANG : "en_US.UTF-8",
  };
}
