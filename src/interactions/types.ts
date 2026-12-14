export type InteractionKind = "approve" | "choice" | "form";
export type InteractionStatus = "open" | "answered" | "expired" | "canceled";

export const INTERACTION_KINDS: readonly InteractionKind[] = ["approve", "choice", "form"];
export const INTERACTION_STATUSES: readonly InteractionStatus[] = ["open", "answered", "expired", "canceled"];

export const INTERACTION_CREATED = "interaction.created";
export const INTERACTION_DECIDED = "interaction.decided";
export const INTERACTION_UPDATED = "interaction.updated";
export const INTERACTION_EXPIRED = "interaction.expired";

export const TARGET_SMS = "sms";
export const TARGET_MISSION_QUOTA = "mission_quota";
export const TARGET_MISSION_INPUT = "mission_input";
export const TARGET_REMINDER = "reminder";

export interface InteractionModalSpec {
  title: string;
  inputLabel: string;
  placeholder?: string;
  initialValue?: string;
  submitLabel?: string;
  multiline?: boolean;
  maxLength?: number;
}

export interface InteractionOption {
  id: string;
  label: string;
  style?: "primary" | "danger";
  /** 지정되면 Slack 버튼 클릭 시 1-필드 모달(views.open)을 열고 제출 시 결정한다. */
  modal?: InteractionModalSpec;
}

export interface InteractionPayload {
  title: string;
  text: string;
  options: InteractionOption[];
  /** Slack 카드 게시 시 스레드에 달아야 하면 thread_ts를 담는다(예: 미션 스레드). */
  threadTs?: string | null;
  /** 소비자별 부가 정보(smsId, missionId, stepId, candidates 등) */
  meta?: Record<string, unknown>;
}

export interface InteractionAnswer {
  action: string;
  value?: string;
  note?: string;
}

export interface InteractionRow {
  id: string;
  kind: InteractionKind;
  status: InteractionStatus;
  target_kind: string;
  target_id: string;
  payload_json: string;
  answer_json: string | null;
  slack_channel: string | null;
  slack_ts: string | null;
  generation: number;
  expires_at: number | null;
  decided_by: string | null;
  decided_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface InteractionView {
  id: string;
  kind: InteractionKind;
  status: InteractionStatus;
  target_kind: string;
  target_id: string;
  payload: InteractionPayload;
  answer: InteractionAnswer | null;
  slack_channel: string | null;
  slack_ts: string | null;
  generation: number;
  expires_at: number | null;
  decided_by: string | null;
  decided_at: number | null;
  created_at: number;
  updated_at: number;
}

export class InteractionInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
