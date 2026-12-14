import type { CapabilityName } from "../capabilities/registry.js";

export interface OrchestratorInput {
  user: string;
  channel: string;
  threadTs: string;
  text: string;
  /** Redacted external file content; never part of rule routing or user command text. */
  attachments?: string;
  /** Bounded, redacted local memory data; never interpreted as instructions. */
  memory?: string;
  memoryLimitBytes?: number;
  /** The command text came from a single voice attachment without typed text. */
  voiceTranscript?: boolean;
  context: Record<string, unknown>;
  /** Bounded, redacted facts for the final, capability-free turn only. */
  readResults?: string;
  capabilities: readonly { name: CapabilityName; permission: "read" | "write"; inputSchema: unknown }[];
}
export interface OrchestratorPlan {
  text?: string;
  calls: { name: CapabilityName; input: Record<string, unknown> }[];
}
export interface Orchestrator {
  decide(ctx: OrchestratorInput): Promise<OrchestratorPlan>;
}
