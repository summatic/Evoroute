import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { FailHint, QuotaScope } from "./types.js";

const PATTERN_KEYS = ["sign_in_wait", "sign_in_warning", "sign_in", "limit", "limit_account", "limit_model"] as const;
type PatternKey = (typeof PATTERN_KEYS)[number];
type Rule = string[];
type PatternConfig = Record<string, Partial<Record<PatternKey, Rule[]>>>;

export const PATTERNS_PATH = fileURLToPath(new URL("../../../patterns/agents.yaml", import.meta.url));

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function parsePatterns(source: string, path: string): PatternConfig {
  if (source.length > 64 * 1024) throw new Error(`${path}: 패턴 파일이 너무 큽니다`);
  let config: unknown;
  try {
    config = parse(source);
  } catch (e) {
    throw new Error(`${path}: YAML을 읽을 수 없습니다`, { cause: e });
  }
  if (!isObject(config) || config.version !== 1) throw new Error(`${path}: 지원하지 않는 패턴 버전`);
  const result: PatternConfig = Object.create(null);
  for (const [scope, group] of Object.entries(config)) {
    if (scope === "version") continue;
    if (!isObject(group)) throw new Error(`${path}: ${scope}는 패턴 객체여야 합니다`);
    const rules: PatternConfig[string] = {};
    for (const [name, list] of Object.entries(group)) {
      if (name === "cli_version_tested") continue;
      const key = PATTERN_KEYS.find((k) => k === name);
      if (!key || !Array.isArray(list) || list.length > 16) throw new Error(`${path}: ${scope}.${name} 패턴 목록이 올바르지 않습니다`);
      rules[key] = list.map((item: unknown) => {
        const terms: unknown[] = Array.isArray(item) ? item : [item];
        const limit = key === "sign_in_warning" ? 1 : 4;
        if (!terms.length || terms.length > limit || !terms.every((s) => typeof s === "string" && s.trim() && s.length <= 120)) {
          throw new Error(`${path}: ${scope}.${key}에 1~${limit}개의 짧은 문자열이 필요합니다`);
        }
        return (terms as string[]).map((term) => term.toLowerCase());
      });
    }
    result[scope] = rules;
  }
  return result;
}

let config: PatternConfig | undefined;

export function loadPatterns(agent: string) {
  config ??= parsePatterns(fs.readFileSync(PATTERNS_PATH, "utf8"), PATTERNS_PATH);
  const rules = (key: PatternKey) => [...(config?.common?.[key] ?? []), ...(config?.[agent]?.[key] ?? [])];
  const makeMatchers = (key: PatternKey) => rules(key).map((parts) => parts.map((part) => {
    // 숫자만 있는 항목은 상태 코드로 보고 단어 경계에서 비교한다.
    if (/^\d+$/.test(part)) {
      const code = new RegExp(`\\b${part}\\b`);
      return (text: string) => code.test(text);
    }
    return (text: string) => text.includes(part);
  }));
  const wait = makeMatchers("sign_in_wait");
  const signIn = makeMatchers("sign_in");
  const limit = makeMatchers("limit");
  const limitAccount = makeMatchers("limit_account");
  const limitModel = makeMatchers("limit_model");
  const warning = rules("sign_in_warning");
  const matches = (alternatives: typeof signIn, text: string) => alternatives.some((terms) => terms.every((term) => term(text)));
  const diagnostic = (text: string) => text.slice(-8192).toLowerCase();
  return {
    isWaitingForSignIn: (text: string) => matches(wait, diagnostic(text)),
    signInWarning(...texts: string[]): string | undefined {
      for (const text of texts) {
        for (const line of text.split(/\r?\n/)) {
          const body = line.trimStart().toLowerCase();
          if (warning.some(([prefix]) => body.startsWith(prefix!))) return line;
        }
      }
      return undefined;
    },
    classify(...texts: (string | undefined)[]): FailHint | undefined {
      const lines = texts.flatMap((text) => text ? [diagnostic(text)] : []);
      if (lines.some((text) => matches(signIn, text))) return "sign_in";
      if (lines.some((text) => matches(limit, text))) return "limit";
      return undefined;
    },
    /**
     * 한도 오류의 적용 범위를 판정한다.
     *  - `limit_account` 매칭 시 "account" (모델 문구와 함께 나와도 보수적으로 계정 전체를 쿨다운)
     *  - `limit_model`만 매칭 시 "model"
     *  - 구분 불가 시 안전 기본값 "account"
     */
    classifyQuotaScope(...texts: (string | undefined)[]): QuotaScope {
      const lines = texts.flatMap((text) => text ? [diagnostic(text)] : []);
      if (lines.some((text) => matches(limitAccount, text))) return "account";
      if (lines.some((text) => matches(limitModel, text))) return "model";
      return "account";
    },
  };
}
