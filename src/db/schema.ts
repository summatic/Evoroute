/**
 * SQLite 스키마. 설계 v1.1 7장을 그대로 옮겼다.
 * 바꿀 때는 SCHEMA_VERSION을 올리고 migrate()에 단계를 추가한다.
 */
export const SCHEMA_VERSION = 13;

const AGENT_STATS_VIEW = `
CREATE VIEW agent_stats AS
SELECT a.agent, a.model, rd.category,
       COUNT(*)                                            AS runs,
       SUM(a.status = 'succeeded')                         AS ok,
       ROUND(1.0 * SUM(a.status = 'succeeded') / COUNT(*), 3) AS success_rate,
       SUM(a.fail_class = 'limited')                       AS limited,
       AVG(a.finished_at - a.started_at) / 60000.0         AS avg_minutes
FROM attempts a LEFT JOIN route_decisions rd ON rd.id = a.route_decision_id
WHERE a.finished_at IS NOT NULL
GROUP BY a.agent, a.model, rd.category;
`;

export const SCHEMA_V1 = `
CREATE TABLE workflow_defs (
  id            TEXT NOT NULL,
  version       INTEGER NOT NULL,
  yaml          TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (id, version)
);

CREATE TABLE policy_bundles (
  id             TEXT PRIMARY KEY,
  router_sha     TEXT NOT NULL, classifier_sha TEXT NOT NULL,
  workflows_sha  TEXT NOT NULL, prompts_sha    TEXT NOT NULL,
  manifest_json  TEXT NOT NULL,
  promoted_at    INTEGER, promoted_by TEXT, staging_ref TEXT
);

CREATE TABLE missions (
  id            TEXT PRIMARY KEY,
  workflow_id   TEXT NOT NULL,
  workflow_ver  INTEGER NOT NULL,
  title         TEXT,
  inputs_json   TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN
                 ('queued','running','succeeded','failed','canceled','aborted_limit')),
  end_reason    TEXT,
  source        TEXT NOT NULL,
  slack_channel TEXT, slack_thread_ts TEXT, requested_by TEXT,
  bundle_id     TEXT REFERENCES policy_bundles(id),
  eval_run_id   TEXT,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
  FOREIGN KEY (workflow_id, workflow_ver) REFERENCES workflow_defs(id, version)
);
CREATE INDEX missions_by_time   ON missions(created_at DESC);
CREATE INDEX missions_by_status ON missions(status, created_at DESC);

CREATE TABLE step_runs (
  mission_id    TEXT NOT NULL REFERENCES missions(id),
  step_id       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  depends_on    TEXT NOT NULL,
  depth         INTEGER NOT NULL,
  status        TEXT NOT NULL CHECK (status IN
                 ('pending','ready','routing','waiting_quota','running','verifying',
                  'retry_pending','succeeded','failed','skipped_by_condition','blocked')),
  attempts_used INTEGER NOT NULL DEFAULT 0,
  final_attempt_id TEXT,
  output_summary TEXT,
  started_at INTEGER, finished_at INTEGER,
  PRIMARY KEY (mission_id, step_id)
);

CREATE TABLE route_decisions (
  id            TEXT PRIMARY KEY,
  mission_id    TEXT NOT NULL, step_id TEXT NOT NULL,
  category      TEXT, difficulty TEXT,
  candidates_json TEXT NOT NULL,
  classifier_json TEXT,
  chosen_agent  TEXT NOT NULL, chosen_model TEXT,
  decided_by    TEXT NOT NULL CHECK (decided_by IN ('pinned','single_candidate','classifier','fallback','explore')),
  bundle_id     TEXT REFERENCES policy_bundles(id),
  explore_branch_prob REAL,
  within_branch_prob  REAL,
  propensity    REAL,
  outcome_class TEXT CHECK (outcome_class IN ('performance','availability')),
  created_at    INTEGER NOT NULL
);

CREATE TABLE attempts (
  id            TEXT PRIMARY KEY,
  mission_id    TEXT NOT NULL,
  step_id       TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  agent         TEXT NOT NULL,
  model         TEXT, effort TEXT,
  model_resolved TEXT,
  cli_version   TEXT,
  route_decision_id TEXT REFERENCES route_decisions(id),
  reason        TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN
                 ('preparing','launching','running','killing','succeeded','failed','lost')),
  fail_class    TEXT,
  fail_signature TEXT,
  exit_code     INTEGER,
  workspace     TEXT NOT NULL,
  tmux_target   TEXT,
  run_dir       TEXT NOT NULL,
  session_ref   TEXT,
  provider_usage_json TEXT,
  estimated_usage REAL,
  collected_at  INTEGER,
  handoff_md    TEXT,
  started_at INTEGER, finished_at INTEGER,
  FOREIGN KEY (mission_id, step_id) REFERENCES step_runs(mission_id, step_id),
  UNIQUE (mission_id, step_id, seq)
);
CREATE INDEX attempts_by_agent ON attempts(agent, model, finished_at);

CREATE TABLE verifications (
  attempt_id    TEXT NOT NULL REFERENCES attempts(id),
  idx           INTEGER NOT NULL,
  type          TEXT NOT NULL,
  verdict       TEXT NOT NULL CHECK (verdict IN ('pass','fail','error','skipped')),
  evidence      TEXT,
  judge_attempt_id TEXT,
  reruns        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, idx)
);

CREATE TABLE events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  at            INTEGER NOT NULL,
  mission_id    TEXT, step_id TEXT, attempt_id TEXT,
  type          TEXT NOT NULL,
  source        TEXT NOT NULL,
  data_json     TEXT
);
CREATE INDEX events_by_mission ON events(mission_id, seq);

CREATE TABLE artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL REFERENCES attempts(id),
  kind TEXT NOT NULL,
  path TEXT, inline_text TEXT, bytes INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE agent_health (
  agent TEXT NOT NULL, model TEXT NOT NULL DEFAULT '*',
  state TEXT NOT NULL CHECK (state IN ('ok','cooldown','unavailable')),
  cooldown_until INTEGER, reason TEXT, cli_version TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (agent, model)
);
CREATE TABLE quota_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL, model TEXT, at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  attempt_id TEXT, detail TEXT
);

${AGENT_STATS_VIEW}
`;

/**
 * v2 (2단계 워크플로우 엔진)
 *  - step_runs.status: 'blocked'를 'upstream_failed'로 바꾼다(리뷰 R-7: attempt의 blocked와 뜻이 겹친다).
 *    SQLite는 CHECK를 고칠 수 없어 표를 다시 만든다. attempts가 이 표를 외래 키로 가리키므로
 *    호출하는 쪽이 foreign_keys를 끈 채 실행하고, 끝나면 foreign_key_check로 확인한다.
 *  - step_runs.workspace: 단계의 작업 폴더를 첫 attempt 때 고정한다(재시도가 앞 attempt의 파일을 이어 쓴다).
 *  - workflow_defs: prompt_file 내용 스냅샷(files_json)과 등록한 파일 경로(source_path).
 *  - missions: 미션 실행권(리뷰 1·2라운드). 같은 미션을 두 프로세스가 동시에 돌리지 않도록 실행기가
 *    BEGIN IMMEDIATE로 자기 pid·프로세스 시작 시각·토큰을 적고, 끝나면 지운다. (pid, 시작 시각)이 같은
 *    프로세스가 없으면(죽었거나 pid가 재사용됨) 회수한다.
 */
export const SCHEMA_V2 = `
CREATE TABLE step_runs_v2 (
  mission_id    TEXT NOT NULL REFERENCES missions(id),
  step_id       TEXT NOT NULL,
  kind          TEXT NOT NULL,
  depends_on    TEXT NOT NULL,
  depth         INTEGER NOT NULL,
  status        TEXT NOT NULL CHECK (status IN
                 ('pending','ready','routing','waiting_quota','running','verifying',
                  'retry_pending','succeeded','failed','skipped_by_condition','upstream_failed')),
  attempts_used INTEGER NOT NULL DEFAULT 0,
  final_attempt_id TEXT,
  output_summary TEXT,
  started_at INTEGER, finished_at INTEGER,
  -- 단계의 작업 폴더. 첫 attempt 때 정하고 재시도·승격도 같은 폴더를 이어 쓴다(리뷰 3라운드 C).
  workspace TEXT,
  PRIMARY KEY (mission_id, step_id)
);
INSERT INTO step_runs_v2 (mission_id, step_id, kind, depends_on, depth, status,
                          attempts_used, final_attempt_id, output_summary, started_at, finished_at)
  SELECT mission_id, step_id, kind, depends_on, depth,
         CASE status WHEN 'blocked' THEN 'upstream_failed' ELSE status END,
         attempts_used, final_attempt_id, output_summary, started_at, finished_at
  FROM step_runs;
DROP TABLE step_runs;
ALTER TABLE step_runs_v2 RENAME TO step_runs;

ALTER TABLE workflow_defs ADD COLUMN files_json TEXT;
ALTER TABLE workflow_defs ADD COLUMN source_path TEXT;

ALTER TABLE missions ADD COLUMN runner_pid INTEGER;
ALTER TABLE missions ADD COLUMN runner_start TEXT;
ALTER TABLE missions ADD COLUMN runner_token TEXT;
ALTER TABLE missions ADD COLUMN runner_lease_at INTEGER;
`;


/** v3: 쿼터 대기 상태를 미션에도 투영한다. 기존 미션 실행권과 외래 키는 유지한다. */
export const SCHEMA_V3 = `
CREATE TABLE missions_v3 (
  id            TEXT PRIMARY KEY,
  workflow_id   TEXT NOT NULL,
  workflow_ver  INTEGER NOT NULL,
  title         TEXT,
  inputs_json   TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN
                 ('queued','running','waiting_quota','succeeded','failed','canceled','aborted_limit')),
  end_reason    TEXT,
  source        TEXT NOT NULL,
  slack_channel TEXT, slack_thread_ts TEXT, requested_by TEXT,
  bundle_id     TEXT REFERENCES policy_bundles(id),
  eval_run_id   TEXT,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
  runner_pid INTEGER, runner_start TEXT, runner_token TEXT, runner_lease_at INTEGER,
  FOREIGN KEY (workflow_id, workflow_ver) REFERENCES workflow_defs(id, version)
);
INSERT INTO missions_v3 SELECT * FROM missions;
DROP TABLE missions;
ALTER TABLE missions_v3 RENAME TO missions;
CREATE INDEX missions_by_time   ON missions(created_at DESC);
CREATE INDEX missions_by_status ON missions(status, created_at DESC);
CREATE INDEX events_by_type_time ON events(type, at);
`;

/**
 * v4 (상주 데몬)
 *  - missions.cancel_requested_at: 실행 중 미션의 취소 요청. 그 미션을 돌리는 엔진이 보고 기존 중단 경로로 attempt를 멈춘 뒤
 *    미션을 canceled로 닫는다. queued 미션은 요청 즉시 canceled가 되므로 이 열을 쓰지 않는다.
 *  - daemon_lease: 데이터 DB 하나에 데몬 하나(행은 id=1 하나뿐). 미션 실행권과 같이 (pid, 프로세스 시작 시각)으로 생존을 본다.
 *  - missions_queue: 대기열에서 가장 오래된 것부터 꺼낸다.
 */
export const SCHEMA_V4 = `
ALTER TABLE missions ADD COLUMN cancel_requested_at INTEGER;
CREATE TABLE daemon_lease (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  pid         INTEGER NOT NULL,
  start       TEXT NOT NULL,
  token       TEXT NOT NULL,
  port        INTEGER,
  version     TEXT,
  acquired_at INTEGER NOT NULL
);
CREATE INDEX missions_queue ON missions(status, created_at, id);
`;

/** v5: 선택 없는 라우팅 결정과 probe 이력, 5시간 자체 집계에 쓰는 인덱스. */
export const SCHEMA_V5 = `
DROP VIEW agent_stats;
CREATE TABLE route_decisions_v5 (
  id            TEXT PRIMARY KEY,
  mission_id    TEXT NOT NULL, step_id TEXT NOT NULL,
  category      TEXT, difficulty TEXT,
  candidates_json TEXT NOT NULL,
  classifier_json TEXT,
  chosen_agent  TEXT, chosen_model TEXT,
  decided_by    TEXT NOT NULL CHECK (decided_by IN ('rule','policy','pinned','single_candidate','classifier','fallback','explore')),
  bundle_id     TEXT REFERENCES policy_bundles(id),
  explore_branch_prob REAL,
  within_branch_prob REAL,
  propensity    REAL,
  outcome_class TEXT CHECK (outcome_class IN ('performance','availability')),
  created_at    INTEGER NOT NULL,
  reason        TEXT,
  input_json    TEXT
);
INSERT INTO route_decisions_v5 SELECT *, NULL, NULL FROM route_decisions;
DROP TABLE route_decisions;
ALTER TABLE route_decisions_v5 RENAME TO route_decisions;
CREATE INDEX route_decisions_by_mission ON route_decisions(mission_id, created_at);
${AGENT_STATS_VIEW}
ALTER TABLE agent_health ADD COLUMN probe_failures INTEGER NOT NULL DEFAULT 0 CHECK (probe_failures BETWEEN 0 AND 2);
ALTER TABLE agent_health ADD COLUMN probe_checked_at INTEGER;
ALTER TABLE agent_health ADD COLUMN probe_reason TEXT;
CREATE INDEX attempts_by_agent_started ON attempts(agent, started_at);
`;

/**
 * v6 (mission-8 운영 경보·스케줄러, 문자 연동 공용 계약)
 *  - ops_alerts: 0-토큰 헬스체크 경보. 같은 fingerprint의 open 행은 하나뿐이고(상태 전환 때만 알림), 복구되면 resolved로 닫는다.
 *  - schedules / schedule_runs: config.json schedules를 동기화한 내장 스케줄러의 정의·실행 기록.
 *  - sms_messages / sms_replies: 후속 imsg-bridge(수신·분류·답장)와 dashboard-ext(조회)가 같이 쓰는 표. 본문은 가린 사본만 둔다.
 * 새 표만 만들고 기존 표는 건드리지 않으므로 v5 데이터는 그대로 남는다.
 */
export const SCHEMA_V6 = `
CREATE TABLE ops_alerts (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  severity      TEXT NOT NULL CHECK (severity IN ('info','warn','critical')),
  fingerprint   TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('open','resolved')),
  message       TEXT NOT NULL,
  detail_json   TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  notified_at   INTEGER,
  resolved_at   INTEGER
);
CREATE INDEX ops_alerts_by_fingerprint ON ops_alerts(fingerprint, status);
CREATE INDEX ops_alerts_by_seen ON ops_alerts(last_seen_at DESC);

CREATE TABLE schedules (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('script','workflow','briefing')),
  cron          TEXT,
  every_minutes INTEGER,
  jitter_sec    INTEGER NOT NULL DEFAULT 60,
  enabled       INTEGER NOT NULL DEFAULT 1,
  silent_token  TEXT DEFAULT 'NO_REPLY',
  spec_json     TEXT NOT NULL,
  last_run_at   INTEGER,
  next_run_at   INTEGER,
  last_status   TEXT,
  last_summary  TEXT,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE schedule_runs (
  id             TEXT PRIMARY KEY,
  schedule_id    TEXT NOT NULL REFERENCES schedules(id),
  slot_at        INTEGER,
  status         TEXT NOT NULL CHECK (status IN ('running','succeeded','suppressed','failed')),
  mission_id     TEXT,
  output_summary TEXT,
  error          TEXT,
  owner_pid      INTEGER,
  owner_start    TEXT,
  owner_token    TEXT,
  child_pgid     INTEGER,
  child_start    TEXT,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER
);
CREATE INDEX schedule_runs_by_schedule ON schedule_runs(schedule_id, started_at DESC);
CREATE UNIQUE INDEX schedule_runs_slot ON schedule_runs(schedule_id, slot_at) WHERE slot_at IS NOT NULL;

CREATE TABLE sms_messages (
  id                TEXT PRIMARY KEY,
  chat_rowid        INTEGER UNIQUE,
  guid              TEXT UNIQUE,
  chat_guid         TEXT,
  sender            TEXT NOT NULL,
  sender_label      TEXT,
  is_from_me        INTEGER NOT NULL DEFAULT 0,
  received_at       INTEGER NOT NULL,
  body_redacted     TEXT NOT NULL,
  otp_blocked       INTEGER NOT NULL DEFAULT 0,
  category          TEXT NOT NULL DEFAULT 'other' CHECK (category IN ('personal','work','ad','notice','otp','other')),
  triage_status     TEXT NOT NULL DEFAULT 'pending' CHECK (triage_status IN ('pending','triaged','replied','dismissed','suppressed')),
  need_reply        INTEGER NOT NULL DEFAULT 0,
  urgency           TEXT DEFAULT 'normal' CHECK (urgency IN ('high','normal','low')),
  summary           TEXT,
  draft_reply       TEXT,
  triage_mission_id TEXT,
  notified_at       INTEGER,
  reminded_at       INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX sms_messages_by_triage ON sms_messages(triage_status, received_at DESC);
CREATE INDEX sms_messages_by_reply ON sms_messages(need_reply, reminded_at);

CREATE TABLE sms_replies (
  id               TEXT PRIMARY KEY,
  sms_id           TEXT NOT NULL REFERENCES sms_messages(id),
  idempotency_key  TEXT NOT NULL UNIQUE,
  recipient        TEXT NOT NULL,
  body             TEXT NOT NULL,
  approved_by      TEXT NOT NULL,
  approved_channel TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('queued','sending','sent','failed')),
  sent_guid        TEXT,
  error            TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  sent_at          INTEGER
);
CREATE INDEX sms_replies_by_status ON sms_replies(status, created_at);
`;

/**
 * v7 (mission-9 Stage 1: 범용 interactions 엔진)
 *  - interactions: Slack 선택지 카드·수정 모달·로컬 API가 공유하는 범용 승인·선택·입력 상태 표.
 *  - generation: 상태 전이마다 1씩 증가시켜 동시 연타·재전달·오래된 카드 갱신을 가른다.
 *  - 새 표만 추가하므로 기존 v6 데이터는 100% 보존된다.
 */
export const SCHEMA_V7 = `
CREATE TABLE interactions (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('approve','choice','form')),
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','expired','canceled')),
  target_kind   TEXT NOT NULL,
  target_id     TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  answer_json   TEXT,
  slack_channel TEXT,
  slack_ts      TEXT,
  generation    INTEGER NOT NULL DEFAULT 0,
  expires_at    INTEGER,
  decided_by    TEXT,
  decided_at    INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX interactions_by_status ON interactions(status, created_at DESC);
CREATE INDEX interactions_by_target ON interactions(target_kind, target_id, status);
CREATE INDEX interactions_by_expires ON interactions(status, expires_at) WHERE status = 'open' AND expires_at IS NOT NULL;
`;

/** v8: 입력 대기는 실행 슬롯을 차지하지 않는다. 표 재생성 후 기존 인덱스와 외래 키를 복원한다. */
export const SCHEMA_V8 = `
CREATE TABLE missions_v8 (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_ver INTEGER NOT NULL,
  title TEXT, inputs_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','waiting_quota','waiting_input','succeeded','failed','canceled','aborted_limit')),
  end_reason TEXT, source TEXT NOT NULL,
  slack_channel TEXT, slack_thread_ts TEXT, requested_by TEXT,
  bundle_id TEXT REFERENCES policy_bundles(id), eval_run_id TEXT,
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
  runner_pid INTEGER, runner_start TEXT, runner_token TEXT, runner_lease_at INTEGER,
  cancel_requested_at INTEGER,
  paused_ms INTEGER NOT NULL DEFAULT 0, paused_at INTEGER,
  FOREIGN KEY (workflow_id, workflow_ver) REFERENCES workflow_defs(id, version)
);
INSERT INTO missions_v8 (id,workflow_id,workflow_ver,title,inputs_json,status,end_reason,source,
  slack_channel,slack_thread_ts,requested_by,bundle_id,eval_run_id,created_at,started_at,finished_at,
  runner_pid,runner_start,runner_token,runner_lease_at,cancel_requested_at)
SELECT id,workflow_id,workflow_ver,title,inputs_json,status,end_reason,source,
  slack_channel,slack_thread_ts,requested_by,bundle_id,eval_run_id,created_at,started_at,finished_at,
  runner_pid,runner_start,runner_token,runner_lease_at,cancel_requested_at FROM missions;
DROP TABLE missions;
ALTER TABLE missions_v8 RENAME TO missions;
CREATE INDEX missions_by_time ON missions(created_at DESC);
CREATE INDEX missions_by_status ON missions(status, created_at DESC);
CREATE INDEX missions_queue ON missions(status, created_at, id);

CREATE TABLE step_runs_v8 (
  mission_id TEXT NOT NULL REFERENCES missions(id), step_id TEXT NOT NULL,
  kind TEXT NOT NULL, depends_on TEXT NOT NULL, depth INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','ready','routing','waiting_quota','waiting_input','running','verifying',
    'retry_pending','succeeded','failed','skipped_by_condition','upstream_failed')),
  attempts_used INTEGER NOT NULL DEFAULT 0, final_attempt_id TEXT, output_summary TEXT,
  started_at INTEGER, finished_at INTEGER, workspace TEXT,
  PRIMARY KEY (mission_id, step_id)
);
INSERT INTO step_runs_v8 SELECT * FROM step_runs;
DROP TABLE step_runs;
ALTER TABLE step_runs_v8 RENAME TO step_runs;

CREATE TABLE thread_contexts (
  channel TEXT NOT NULL, thread_ts TEXT NOT NULL,
  user TEXT NOT NULL, context_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (channel, thread_ts)
);
CREATE TABLE slack_ingress (
  event_id TEXT PRIMARY KEY, channel TEXT NOT NULL, thread_ts TEXT NOT NULL, received_at INTEGER NOT NULL
);
CREATE TABLE orchestrator_calls (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, model TEXT,
  started_at INTEGER NOT NULL, finished_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','limited'))
);
CREATE INDEX orchestrator_calls_by_agent ON orchestrator_calls(agent,model,started_at);
`;

/**
 * v9 (mission-10 Stage 3-A: 동적 리마인더 별도 테이블)
 *  - 보안 불변식: schedules(config.json 신뢰 경계)와 물리 분리된 알림 전용 표. 명령·워크플로우 실행 필드를 갖지 않는다.
 *  - 기존 v8 표(missions·step_runs·interactions·schedules·orchestrator_calls 등)는 100% 보존된다.
 */
export const SCHEMA_V9 = `
CREATE TABLE reminders (
  id             TEXT PRIMARY KEY,
  channel        TEXT NOT NULL,
  thread_ts      TEXT,
  requested_by   TEXT NOT NULL,
  message        TEXT NOT NULL,
  fire_at        INTEGER NOT NULL,
  status         TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','notified','done','canceled')),
  snooze_count   INTEGER NOT NULL DEFAULT 0,
  interaction_id TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX reminders_by_fire ON reminders(status, fire_at) WHERE status = 'scheduled';
CREATE INDEX reminders_by_created ON reminders(created_at DESC);
`;

/** v10: local Markdown index and durable approved-write receipts. */
export const SCHEMA_V10 = `
CREATE TABLE memory_files (
  file TEXT PRIMARY KEY, mtime_ms REAL NOT NULL, size INTEGER NOT NULL,
  sha256 TEXT NOT NULL, indexed_at INTEGER NOT NULL
);
CREATE TABLE memory_chunks (
  id INTEGER PRIMARY KEY, file TEXT NOT NULL REFERENCES memory_files(file) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(file, ordinal)
);
CREATE INDEX memory_chunks_file ON memory_chunks(file, ordinal);
CREATE VIRTUAL TABLE memory_fts USING fts5(file, body, content='memory_chunks', content_rowid='id', tokenize='unicode61');
CREATE TRIGGER memory_chunks_ai AFTER INSERT ON memory_chunks BEGIN
  INSERT INTO memory_fts(rowid,file,body) VALUES(new.id,new.file,new.body);
END;
CREATE TRIGGER memory_chunks_ad AFTER DELETE ON memory_chunks BEGIN
  INSERT INTO memory_fts(memory_fts,rowid,file,body) VALUES('delete',old.id,old.file,old.body);
END;
CREATE TABLE memory_writes (interaction_id TEXT PRIMARY KEY REFERENCES interactions(id), file TEXT NOT NULL,
  sha256 TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE memory_failures (interaction_id TEXT PRIMARY KEY REFERENCES interactions(id), attempts INTEGER NOT NULL,
  next_at INTEGER NOT NULL);
`;

/** 이행 시각(밀리초). 한 SQL 문 안에서는 같은 값이다. */
const NOW_MS = `CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`;

/** 잘못된 JSON 한 줄 때문에 이행 전체가 실패하지 않게, 유효한 JSON일 때만 값을 꺼낸다. */
const jsonAt = (column: string, pathExpr: string) => `json_extract(CASE WHEN json_valid(${column}) THEN ${column} END, '${pathExpr}')`;

/** interactions 행 i가 이름 nameExpr인 capability 쓰기의 승인(answered + approve)인가. 옛 기록 정산과 INSERT 트리거가 같은 조건을 쓴다. */
const approvedCapability = (i: string, nameExpr: string) => `${i}.kind = 'approve' AND ${i}.target_kind = 'capability' AND ${i}.status = 'answered'
    AND ${jsonAt(`${i}.answer_json`, "$.action")} = 'approve' AND ${jsonAt(`${i}.payload_json`, "$.meta.name")} = ${nameExpr}`;

/**
 * 옛 Google 쓰기 기록(events)을 승인 건마다 한 번에 분류한다. events는 interactionId로 한 번만 묶고 interactions는 PK로 붙인다
 * (그냥 JOIN이면 플래너가 interactions를 바깥에 두고 이름 자동 인덱스로 집계를 훑어 건수의 제곱이 된다).
 * 대상: 승인된 calendar.create·gmail.send interaction이고 capability.executed 이벤트가 있는 건. interaction이 없거나
 * 승인이 아니거나 이름이 다른 이벤트는 건너뛴다. 분류 순서:
 *  1. google.write.finished status='sent'가 하나라도 있으면 succeeded(보낸 기록이 있다).
 *  2. sent·failed가 아닌 finished가 있으면 unknown, code 'unrecognized_result'.
 *  3. google.write.started 수가 failed 수보다 많으면(결과 없는 시작이 남음) unknown, code 'started_without_result'.
 *  4. failed만 있으면 failed. code = 마지막 failed의 code 그대로.
 *  5. started·finished가 없으면 queued.
 */
const LEGACY_GOOGLE = `
WITH ev AS (
  SELECT seq, at, type, CASE WHEN json_valid(data_json) THEN data_json END AS j
  FROM events WHERE type IN ('capability.executed','google.write.started','google.write.finished')
),
agg AS (
  SELECT json_extract(j,'$.interactionId') AS id,
    MIN(CASE WHEN type = 'capability.executed' AND json_extract(j,'$.name') IN ('calendar.create','gmail.send') THEN json_extract(j,'$.name') END) AS name,
    MIN(CASE WHEN type = 'capability.executed' AND json_extract(j,'$.name') IN ('calendar.create','gmail.send') THEN at END) AS queued_at,
    SUM(type = 'google.write.started') AS started,
    MIN(CASE WHEN type = 'google.write.started' THEN at END) AS started_at,
    SUM(type = 'google.write.finished' AND json_extract(j,'$.status') IS 'sent') AS sent,
    SUM(type = 'google.write.finished' AND json_extract(j,'$.status') IS 'failed') AS failed,
    SUM(type = 'google.write.finished' AND json_extract(j,'$.status') IS NOT 'sent' AND json_extract(j,'$.status') IS NOT 'failed') AS other,
    MAX(CASE WHEN type = 'google.write.finished' THEN at END) AS finished_at,
    MAX(CASE WHEN type = 'google.write.finished' AND json_extract(j,'$.status') IS 'failed' THEN seq END) AS failed_seq
  FROM ev GROUP BY 1
),
classified AS (
  SELECT a.id, a.name, a.queued_at, a.started, a.started_at, a.finished_at,
    CASE
      WHEN a.sent > 0 THEN 'succeeded'
      WHEN a.other > 0 OR a.started > a.failed THEN 'unknown'
      WHEN a.failed > 0 THEN 'failed'
      ELSE 'queued'
    END AS status,
    CASE
      WHEN a.sent > 0 THEN NULL
      WHEN a.other > 0 THEN 'unrecognized_result'
      WHEN a.started > a.failed THEN 'started_without_result'
      WHEN a.failed > 0 THEN (SELECT ${jsonAt("f.data_json", "$.code")} FROM events f WHERE f.seq = a.failed_seq)
    END AS code
  FROM agg a CROSS JOIN interactions i ON i.id = a.id -- CROSS JOIN: 집계를 바깥에 두고 interactions는 PK로 찾게 고정한다
  WHERE a.queued_at IS NOT NULL AND ${approvedCapability("i", "a.name")}
)`;

/**
 * v11 옛 기록 정산: 옛 코드가 events·memory_writes에만 남긴 승인 외부 효과를 approved_effects에 반영한다. 세 문장이다.
 *  1. Google: 행이 없는 승인 건에 LEGACY_GOOGLE 분류대로 행을 만든다. succeeded·failed는 finished_at = notified_at =
 *     마지막 finished 시각(옛 코드는 finished와 안내를 한 트랜잭션에서 남겼다). unknown은 finished_at = 정산 시각,
 *     notified_at = NULL(불명 안내를 아직 보내지 않음). attempt = started 수, started_at = 첫 started, created_at = 첫 capability.executed.
 *  2. Google: 새 계약 실행자가 한 번도 잡지 않은 행(owner IS NULL) 가운데 queued·unknown 행을, 그 뒤 옛 코드가 남긴 이벤트로
 *     다시 분류해 더 진행된 상태로만 옮긴다(queued → succeeded·failed·unknown, unknown → succeeded·failed).
 *     queued·started로 되돌리지 않고, owner가 있는 행·succeeded·failed 행은 건드리지 않는다.
 *  3. 메모리: 행이 없고 승인된 memory.propose의 memory_writes 영수증마다 succeeded 행. file, final_sha256 = result_sha256 =
 *     영수증 해시(옛 코드는 적용한 파일 해시가 기대 해시와 같음을 확인한 뒤 영수증을 썼다), base_sha256 = 승인 payload의 기준 해시.
 * v11 이행이 이 SQL을 실행한다. b07 병합 뒤 Google 쓰기·메모리 적용 코드가 approved_effects로 옮겨가기 전까지(또는 옛 데몬이
 * 도는 동안 새 CLI가 이행한 경우) 옛 코드는 events·memory_writes에만 기록하므로, 새 실행자는 claim하기 전에(기동 때, 그리고
 * claim과 같은 쓰기 트랜잭션 안에서) 이 SQL을 다시 실행해 따라잡는다. 여러 번 실행해도 결과가 같다(멱등).
 * 이 정산이 옳으려면 새 코드는 행 상태를 먼저(같은 트랜잭션에서) 바꾼 뒤에만 google.write.* 이벤트를 남겨야 한다.
 * events·memory_writes·memory_failures는 지우지도 바꾸지도 않는다. v11이 쓴 그대로 동결한다: 매핑을 바꿀 일이 생기면
 * 이 상수를 고치지 말고 새 버전과 새 상수를 만든다.
 */
export const APPROVED_EFFECTS_RECONCILE_V11 = `
${LEGACY_GOOGLE}
INSERT INTO approved_effects (interaction_id, name, status, attempt, owner, code, receipt_id,
  file, base_sha256, final_sha256, result_sha256, created_at, started_at, finished_at, notified_at, updated_at)
SELECT c.id, c.name, c.status, c.started, NULL, c.code, NULL, NULL, NULL, NULL, NULL,
  c.queued_at, c.started_at,
  CASE c.status WHEN 'unknown' THEN ${NOW_MS} WHEN 'queued' THEN NULL ELSE c.finished_at END,
  CASE WHEN c.status IN ('succeeded','failed') THEN c.finished_at END,
  CASE c.status WHEN 'unknown' THEN ${NOW_MS} ELSE COALESCE(c.finished_at, c.started_at, c.queued_at) END
FROM classified c
WHERE NOT EXISTS (SELECT 1 FROM approved_effects e WHERE e.interaction_id = c.id);

${LEGACY_GOOGLE}
UPDATE approved_effects SET
  status = c.status,
  attempt = MAX(approved_effects.attempt, c.started),
  code = c.code,
  started_at = COALESCE(approved_effects.started_at, c.started_at),
  finished_at = CASE c.status WHEN 'unknown' THEN ${NOW_MS} ELSE c.finished_at END,
  notified_at = CASE WHEN c.status IN ('succeeded','failed') THEN c.finished_at ELSE approved_effects.notified_at END,
  updated_at = ${NOW_MS}
FROM classified c
WHERE approved_effects.interaction_id = c.id AND approved_effects.owner IS NULL
  AND ((approved_effects.status = 'queued' AND c.status <> 'queued')
    OR (approved_effects.status = 'unknown' AND c.status IN ('succeeded','failed')));

INSERT INTO approved_effects (interaction_id, name, status, attempt, owner, code, receipt_id,
  file, base_sha256, final_sha256, result_sha256, created_at, started_at, finished_at, notified_at, updated_at)
SELECT w.interaction_id, 'memory.propose', 'succeeded', 1, NULL, NULL, NULL,
  w.file,
  CASE WHEN typeof(${jsonAt("i.payload_json", "$.meta.memoryBaseHash")}) = 'text' THEN ${jsonAt("i.payload_json", "$.meta.memoryBaseHash")} END,
  w.sha256, w.sha256,
  w.created_at, w.created_at, w.created_at, w.created_at, w.created_at
FROM memory_writes w CROSS JOIN interactions i ON i.id = w.interaction_id
WHERE ${approvedCapability("i", "'memory.propose'")}
  AND NOT EXISTS (SELECT 1 FROM approved_effects e WHERE e.interaction_id = w.interaction_id);
`;

/**
 * v11 (mission-12 B07: 승인 외부 효과 저장 계약)
 *  - approved_effects: 승인된 외부 효과 한 건(interaction)당 정확히 한 행(PK = interaction_id, interactions 외래 키).
 *    name은 capability 이름 그대로: Google 쓰기(calendar.create·gmail.send)와 메모리 파일 적용(memory.propose).
 *    승인(answered + approve, payload meta.name = name)된 interaction에만 행을 만들 수 있다(approved_effects_insert_guard).
 *  - status: queued(대기) · started(시작됨, 실행권을 쥠) · succeeded(전송·적용 완료) · failed(실패) · unknown(결과 불명).
 *  - 실행권(claim): UPDATE ... SET status='started', attempt=attempt+1, owner=?, started_at=? WHERE interaction_id=? AND status='queued'.
 *    바뀐 행이 1이면 그 실행자만 외부 효과를 낸다. 종결은 WHERE status='started' AND attempt=? AND owner=?로 조건부로 쓰고,
 *    바뀐 행이 0이면 실행권을 잃은 것이다. owner는 실행자가 정하는 불투명 문자열로, claim 때만 정해지고 그 뒤 바뀌지 않는다.
 *    그래서 owner IS NULL은 '새 계약 실행자가 한 번도 잡지 않은 행'이다.
 *  - 전이(approved_effects_guard 트리거가 강제한다. 어기면 RAISE(ABORT)):
 *      queued → started (attempt +1, owner 지정) | failed (보내기 전 확정 실패)
 *      started → succeeded | failed | unknown | queued (queued는 외부 호출을 하지 않았음을 확실히 알 때만 반납하며 owner는 그대로.
 *                Google 요청을 보낸 뒤나 응답을 기다리던 중 끊긴 건은 unknown이다)
 *      unknown → succeeded | failed, failed → succeeded | unknown (사람이 확인한 결과를 적거나 고칠 때만)
 *      옛 기록 정산(APPROVED_EFFECTS_RECONCILE_V11): owner가 전후 모두 NULL이고 attempt가 줄지 않으면
 *                queued → succeeded | failed | unknown, unknown → succeeded | failed
 *    succeeded는 바뀌지 않고, unknown·failed·succeeded는 queued·started로 돌아가지 않는다(자동 재전송 없음).
 *    같은 상태 안 갱신(notified_at, 영수증 등)은 되지만 attempt·owner는 바꿀 수 없다. interaction_id·name·created_at은 불변이다.
 *  - 행은 지울 수 없다(approved_effects_no_delete). 이미 행이 있는 건에 대한 INSERT는 어떤 형태든(INSERT OR REPLACE·REPLACE·
 *    ON CONFLICT DO UPDATE 포함) 아무것도 바꾸지 않는다(approved_effects_insert_guard가 그 행을 건너뛴다, changes=0).
 *    REPLACE의 암묵 삭제는 recursive_triggers가 꺼져 있으면 삭제 트리거를 거치지 않기 때문이다. 같은 이유로 rowid를 바꾸는
 *    UPDATE OR REPLACE로 다른 행을 지우지 못하게 WITHOUT ROWID로 둔다. 새 행은 INSERT ... ON CONFLICT(interaction_id) DO NOTHING으로
 *    만들고 changes로 새로 만들었는지 확인한다. 기존 행은 UPDATE로만 바꾼다.
 *  - 영수증: receipt_id(Google 응답 리소스 id), result_sha256(메모리 적용 결과 해시). 메모리 적용 의도: file, base_sha256, final_sha256.
 *  - code: failed·unknown 사유. notified_at: 그 결과의 안내를 처리한 시각(NULL이면 아직 안내 전).
 *  - 옛 기록 정산은 APPROVED_EFFECTS_RECONCILE_V11. events·memory_writes·memory_failures는 지우지 않는다.
 */
export const SCHEMA_V11 = `
CREATE TABLE approved_effects (
  interaction_id TEXT NOT NULL PRIMARY KEY REFERENCES interactions(id),
  name           TEXT NOT NULL CHECK (name IN ('calendar.create','gmail.send','memory.propose')),
  status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','started','succeeded','failed','unknown')),
  attempt        INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  owner          TEXT,
  code           TEXT,
  receipt_id     TEXT,
  file           TEXT,
  base_sha256    TEXT,
  final_sha256   TEXT,
  result_sha256  TEXT,
  created_at     INTEGER NOT NULL,
  started_at     INTEGER,
  finished_at    INTEGER,
  notified_at    INTEGER,
  updated_at     INTEGER NOT NULL,
  CHECK (status <> 'started' OR (owner IS NOT NULL AND attempt > 0)),
  CHECK ((status IN ('succeeded','failed','unknown')) = (finished_at IS NOT NULL)),
  CHECK (name <> 'memory.propose' OR (file IS NOT NULL AND final_sha256 IS NOT NULL)),
  CHECK (name <> 'memory.propose' OR status = 'succeeded' OR base_sha256 IS NOT NULL),
  CHECK (name <> 'memory.propose' OR status <> 'succeeded' OR result_sha256 IS NOT NULL)
) WITHOUT ROWID;
CREATE TRIGGER approved_effects_guard BEFORE UPDATE ON approved_effects
WHEN NEW.interaction_id IS NOT OLD.interaction_id OR NEW.name IS NOT OLD.name OR NEW.created_at IS NOT OLD.created_at
  OR NOT (
    (OLD.status = 'queued' AND NEW.status = 'started' AND NEW.attempt = OLD.attempt + 1)
    OR (NEW.attempt = OLD.attempt AND NEW.owner IS OLD.owner AND (
         NEW.status = OLD.status
      OR (OLD.status = 'queued' AND NEW.status = 'failed')
      OR (OLD.status = 'started' AND NEW.status IN ('queued','succeeded','failed','unknown'))
      OR (OLD.status = 'unknown' AND NEW.status IN ('succeeded','failed'))
      OR (OLD.status = 'failed' AND NEW.status IN ('succeeded','unknown'))))
    OR (OLD.owner IS NULL AND NEW.owner IS NULL AND NEW.attempt >= OLD.attempt AND (
         (OLD.status = 'queued' AND NEW.status IN ('succeeded','failed','unknown'))
      OR (OLD.status = 'unknown' AND NEW.status IN ('succeeded','failed'))))
  )
BEGIN
  SELECT RAISE(ABORT, 'approved_effects: 허용되지 않은 변경입니다');
END;
CREATE TRIGGER approved_effects_no_delete BEFORE DELETE ON approved_effects
BEGIN
  SELECT RAISE(ABORT, 'approved_effects: 승인 외부 효과 기록은 지우지 않습니다');
END;
CREATE TRIGGER approved_effects_insert_guard BEFORE INSERT ON approved_effects
BEGIN
  SELECT RAISE(IGNORE) WHERE EXISTS (SELECT 1 FROM approved_effects WHERE interaction_id = NEW.interaction_id);
  SELECT RAISE(ABORT, 'approved_effects: 승인된 interaction에만 행을 만듭니다') WHERE NOT EXISTS (
    SELECT 1 FROM interactions i WHERE i.id = NEW.interaction_id AND ${approvedCapability("i", "NEW.name")});
END;
${APPROVED_EFFECTS_RECONCILE_V11}
CREATE INDEX approved_effects_by_status ON approved_effects(status, created_at);
`;

/** v12: API로 만든 workflow 예약의 정의(user_schedules)와 한 번만 도는 시각(schedules.run_at). */
export const SCHEMA_V12 = `
CREATE TABLE user_schedules (
  id         TEXT PRIMARY KEY,
  spec_json  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
ALTER TABLE schedules ADD COLUMN run_at INTEGER;
`;

/** v13: 일시정지. held_at이 있는 미션은 새 단계를 시작하지 않고, 도는 단계가 끝나면 queued로 돌아가 풀릴 때까지 기다린다. */
export const SCHEMA_V13 = `
ALTER TABLE missions ADD COLUMN held_at INTEGER;
`;
