import path from "node:path";

/**
 * 에이전트와, 에이전트가 고칠 수 있는 폴더에서 도는 명령(검증 명령·git)을 대신 띄우는 실행 파일.
 * `<실행 파일> <명령> <인자…>`로 부르며, 받은 명령을 더 좁은 샌드박스 안에서 exec해야 한다.
 * 데몬·tmux·래퍼는 그대로 돌기 때문에, 토큰·DB·포트를 데몬만 쓰고 에이전트에게는 막을 수 있다.
 * 설정 파일로는 받지 않는다: 그 파일을 고친 쪽이 샌드박스를 끌 수 있기 때문이다.
 */
export function agentLauncher(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = env.EVOROUTE_AGENT_LAUNCHER;
  if (!file) return undefined;
  if (!path.isAbsolute(file)) throw new Error("EVOROUTE_AGENT_LAUNCHER: 절대 경로가 필요합니다");
  return file;
}

/** 띄울 명령 앞에 위 실행 파일을 붙인다. 설정하지 않았으면 그대로 돌려준다. */
export function launched(cmd: string, args: readonly string[]): [string, string[]] {
  const launcher = agentLauncher();
  return launcher ? [launcher, [cmd, ...args]] : [cmd, [...args]];
}
