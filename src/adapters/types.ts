/** 단계마다 하나 고르는 권한 프로필(설계 10.2). */
export const PERMISSION_PROFILES = ["read-only", "workspace-write", "full"] as const;
export type PermissionProfile = (typeof PERMISSION_PROFILES)[number];

export interface BuildInput {
  /** 프롬프트 원문(탭은 이미 공백 4칸으로 편 상태) */
  promptText: string;
  cwd: string;
  runDir: string;
  profile: PermissionProfile;
  model?: string;
  effort?: string;
  /** 바깥 샌드박스 안에서 실행 중. macOS는 샌드박스를 겹쳐 켜지 못하므로 CLI 자체 샌드박스를 쓰지 않는다. */
  externalSandbox?: boolean;
}

export interface LaunchPlan {
  /** argv[0]은 실행 파일 이름. 러너가 실행 시점에 PATH로 절대 경로를 찾는다. */
  argv: string[];
  /**
   * 프롬프트를 어떻게 넘기는가.
   * stdin: 래퍼가 prompt.md를 stdin으로 흘린다(claude, codex).
   * arg: argv 안에 이미 들어 있다(agy -p "<프롬프트>", 스파이크 1.1-2).
   */
  promptVia: "stdin" | "arg";
  /** CLI가 최종 메시지를 따로 쓰는 파일(codex -o) */
  lastMessageFile?: string;
}

/** 실패 원인 힌트. 수거 때 fail_class를 정하는 데 쓴다. */
export type FailHint = "sign_in" | "limit" | "permission";

/** 한도(quota) 적용 범위. 모델 전용 한도는 (agent, model), 계정 전체 한도는 (agent, '*')로 분리한다. */
export type QuotaScope = "account" | "model";

export interface ParsedResult {
  /** CLI가 스스로 성공/실패를 밝혔으면 그 값, 모르면 null */
  ok: boolean | null;
  finalText: string;
  sessionRef?: string;
  modelResolved?: string;
  /** 공급자가 준 사용량 값 그대로(설계 3.6 provider_usage_json) */
  providerUsage?: Record<string, unknown>;
  hint?: FailHint;
  /** hint === "limit"일 때 계정 전체 한도인지 모델 전용 한도인지. 생략·구분 불가 시 안전 기본값 account. */
  quotaScope?: QuotaScope;
  quotaResetAt?: number;
  errorText?: string;
}

export interface Adapter {
  name: string;
  /** 0단계 확인 여부. false면 doctor가 경고한다. */
  verified: boolean;
  build(input: BuildInput): LaunchPlan;
  /** stdout 원문(JSONL)과 보조 파일로 결과를 해석한다. 파싱 실패는 예외 대신 ok=null로 돌려준다. */
  parse(stdout: string, files: { lastMessage?: string | null; stderr?: string }): ParsedResult;
  /** one-shot에서 CLI가 사용자 로그인을 기다리는 stderr 문구. */
  isWaitingForSignIn?(stderr: string): boolean;
  signInWarning?(...texts: string[]): string | undefined;
  versionArgs: string[];
}

export function jsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      out.push(JSON.parse(t) as Record<string, unknown>);
    } catch {
      // 잘린 줄은 건너뛴다(프로세스가 강제 종료된 경우)
    }
  }
  return out;
}
