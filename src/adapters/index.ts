import { agy } from "./agy.js";
import { claude } from "./claude.js";
import { codex } from "./codex.js";
import { fake, fakeArg } from "./fake.js";
import type { Adapter } from "./types.js";

const ADAPTERS = {
  claude,
  codex,
  agy,
};

const FAKE_ADAPTERS = {
  fake,
  "fake-arg": fakeArg,
};

export const REAL_AGENTS = ["claude", "codex", "agy"] as const;

/** 워크플로우에 쓸 수 있는 이름. fake 계열은 등록은 되지만 실행은 EVOROUTE_ENABLE_FAKE=1일 때만 된다. */
export const KNOWN_AGENTS = [...REAL_AGENTS, ...(Object.keys(FAKE_ADAPTERS) as (keyof typeof FAKE_ADAPTERS)[])] as const;

export function getAdapter(name: string): Adapter {
  const adapters: Record<string, Adapter> = process.env.EVOROUTE_ENABLE_FAKE === "1"
    ? { ...ADAPTERS, ...FAKE_ADAPTERS }
    : ADAPTERS;
  const adapter = Object.hasOwn(adapters, name) ? adapters[name] : undefined;
  if (adapter) return adapter;
  throw new Error(`알 수 없는 에이전트: ${name} (가능: ${Object.keys(adapters).join(", ")})`);
}

export type { Adapter } from "./types.js";
