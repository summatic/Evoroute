import { CAPABILITIES, type CapabilityContext, type CapabilityDefinition, type CapabilityName } from "../capabilities/registry.js";
import type { OrchestratorInput } from "./types.js";

/** Safe fallback message when a request is outside supported capabilities or proposed calls lack intent support. */
export const UNSUPPORTED_REPLY = "현재 기능으로는 요청하신 작업을 수행할 수 없습니다.";

/**
 * Intent/keyword routing boundary for natural-language orchestrator requests.
 *
 * Keeps natural language supported by inspecting ONLY the user's current text and the most
 * recent explicit topic in user-role thread history (never untrusted attachments, local memory,
 * or assistant turns). Explicitly named targets (IDs, registered workflows, email recipients,
 * memory write files) bind proposed calls strictly without unioning prior turns; referential
 * follow-ups bind to the active prior turn's explicit targets before generic domain matching.
 * Keyword/intent matching limits clearly unrelated calls without claiming 100% blocking of
 * every ambiguous or adversarial phrasing.
 */

export type IntentInput = Pick<OrchestratorInput, "text" | "context" | "attachments">;
export type ProposedCall = { name: CapabilityName; input: Record<string, unknown> };

const SLACK_MENTION = /[<‹]@[UW][A-Z0-9]+[>›]/g;
const EMAIL_PATTERN = "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}";
const EMAIL_ADDRESS = new RegExp(EMAIL_PATTERN);
const EMAIL_ADDRESS_ALL = new RegExp(EMAIL_PATTERN, "g");
const EMAIL_RECIPIENT_KO = new RegExp(`(${EMAIL_PATTERN})(?:\\s*(?:으?로|에게(?!서)|한테(?!서)|께)|에(?=\\s*(?:답장|회신|보내|전송|발송|메일)))`, "gi");
const EMAIL_RECIPIENT_EN = new RegExp(`\\b(?:to|for|email|mail|reply\\s+to|respond\\s+to|forward\\s+to)\\s+(${EMAIL_PATTERN})`, "gi");
const EMAIL_SOURCE_KO = new RegExp(`(${EMAIL_PATTERN})(?:\\s*(?:에서|에게서|한테서)|의\\s*(?:메일|이메일|내용|주소|연락처))`, "gi");
const EMAIL_SOURCE_EN = new RegExp(`\\bfrom\\s+(${EMAIL_PATTERN})`, "gi");

const MD_NAME_PATTERN = "[\\p{L}\\p{N}_-][\\p{L}\\p{N}_.-]{0,127}\\.md";
const MD_START = "(?:^|[\\s\"'(\\[【「『])";
const MD_END = "(?=$|[\\s\"'.,!?:;)\\]】」』을를은는이가에의로과와도만])";
const MARKDOWN_FILE = new RegExp(`${MD_START}(${MD_NAME_PATTERN})${MD_END}`, "iu");
const MARKDOWN_FILE_ALL = new RegExp(`${MD_START}(${MD_NAME_PATTERN})${MD_END}`, "giu");
const MD_TARGET_KO = new RegExp(`${MD_START}(${MD_NAME_PATTERN})(?:에(?!서)|으?로)(?=$|[\\s\"'.,!?:;)\\]】」』])`, "giu");
const MD_TARGET_EN = new RegExp(`\\b(?:to|into|in)\\s+[\"']?(${MD_NAME_PATTERN})(?=$|[\\s\"'.,!?:;)\\]】」』])`, "giu");
const MD_SOURCE_KO = new RegExp(`${MD_START}(${MD_NAME_PATTERN})(?:에서|의)(?=$|[\\s\"'.,!?:;)\\]】」』])`, "giu");
const MD_SOURCE_EN = new RegExp(`\\bfrom\\s+[\"']?(${MD_NAME_PATTERN})(?=$|[\\s\"'.,!?:;)\\]】」』])`, "giu");

/**
 * Legal workflow key tokens (matching KEY_RE = [A-Za-z0-9_.-]{1,40}), excluded inside emails/paths.
 * The hyphen is last in the delimiter class: "_.-@" would be an ASCII range that swallows "?", ":" and digits,
 * so "run the workflow deploy.test?" must still bind deploy.test.
 */
const WORKFLOW_TOKEN_ALL = /(?<![A-Za-z0-9_.@/-])[A-Za-z0-9_.-]{1,40}(?![A-Za-z0-9_.@/-])/g;

const MISSION_ID_ALL = /\bm_[A-Za-z0-9_-]+\b/gi;
const SMS_ID_ALL = /\bsms_[A-Za-z0-9_-]+\b/gi;
const REMINDER_ID_ALL = /\brem_[A-Za-z0-9_-]+\b/gi;
const INTERACTION_ID = /\bix_[A-Za-z0-9_-]+\b/i;
const KO_DEMONSTRATIVE_MODIFIER = "(?:그|이|저|해당|위|같은|본|말한|말했던|봤던|언급한|보여\\s*준)\\s+";
const STANDALONE_LIST_ONLY =
  /^(?:(?:지금|현재)\s+)?목록(?:\s*(?:보여|알려|확인|조회|어때|어떻게|체크)(?:\s*(?:줘|주세요))?)?[.!?]?$/u;
const MISSION_EN_SUBENTITY =
  "steps?|stages?|phases?|nodes?|tasks?|subtasks?|jobs?|runs?|logs?|history|histories|details?|results?|status(?:es)?|states?|outputs?|errors?|events?|records?|attempts?|entries|entry|fields?|items?|info|information|progress|timelines?|traces?|executions?|metadata|summary|summaries|data|metrics?|actions?|checks?|commands?|messages?|artifacts?|files?|approvals?|inputs?|prompts?|branches?|commits?";
const MISSION_KO_SUBENTITY =
  "단계|작업(?!실|복|장|대|화|물|자)|실행|이력|내역|기록|상태|결과|상세|세부|내용|로그|출력|오류|에러|항목|진행|시도|정보|요약|노드|액션|명령|메시지|메세지|파일|승인|입력|프롬프트|브랜치|커밋";
/** Positive syntactic followers after singular "every/each <entity>" so noun adjuncts ("every mission step") never match. */
const EN_ENTITY_HEAD_END =
  "(?=$|[.,!?;:)\\]}]|\\s+(?:in|on|from|for|with|without|since|before|after|during|by|under|at|to|across|that|which|running|queued|pending|failed|completed|canceled|cancelled|active|open|waiting|finished|started|created|is|are|was|were|has|have|had|please|now|right|currently|today|yesterday|here|there|and|or|but|too|also|so|yet)\\b)";
const SCOPED_MISSION_CONTAINER_EN = new RegExp(
  `\\b(?:within|in|inside|of|for|under|from|on|belonging\\s+to|associated\\s+with|related\\s+to)\\s+(?:(?:that|this|the|a|an|one|same|above|last|latest|previous|current|specific|single|given|my|our)\\s+)?(?:mission\\b|m_[A-Za-z0-9_-]+\\b)|\\b(?:that|this|the|a|an|one|same|above|last|latest|previous|current|specific|single|given)\\s+mission(?:['’]s|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)|\\bm_[A-Za-z0-9_-]+(?:['’]s|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)|\\b(?:every|each|all)\\s+(?:(?:of\\s+)?(?:the|my|our)\\s+)?missions?(?:['’]s?|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)`,
  "iu",
);
const SCOPED_MISSION_CONTAINER_KO = new RegExp(
  `(?:${KO_DEMONSTRATIVE_MODIFIER}|\\bm_[A-Za-z0-9_-]+\\s*|(?<![\\p{L}\\p{N}])(?:특정|해당|단일|하나의)\\s+)미션(?:의|\\s*(?:안|내|속|중|전체|모든|전부)?\\s*(?:${MISSION_KO_SUBENTITY}))|\\bm_[A-Za-z0-9_-]+(?:의|\\s+(?:안|내|속)(?:에|의)?)|(?<![\\p{L}\\p{N}])(?:전체|모든|전부)\\s*미션(?:의|\\s*(?:${MISSION_KO_SUBENTITY}))|(?<!전체\\s|모든\\s|전부\\s)(?<![\\p{L}\\p{N}])미션(?:의\\s*(?:전체\\s*|모든\\s*|전부\\s*)?(?:${MISSION_KO_SUBENTITY})|\\s*(?:전체|모든|전부)?\\s*(?:${MISSION_KO_SUBENTITY})|\\s+(?:안|내|속)(?:에|의)?)`,
  "iu",
);
const MISSION_EN_QUEUE_BLOCKED_FOLLOW =
  "position|order|rank|index|spot|place|number|wait|waiting|time|eta|delay|depth|length|size|entry|entries|item|items|of";
const MISSION_EN_SUBCOLLECTION_AFTER_IN_QUEUE =
  "steps?|stages?|phases?|nodes?|tasks?|subtasks?|jobs?|runs?|entries|entry|items?|actions?|checks?";
const MISSION_KO_QUEUE_BLOCKED_FOLLOW = "순번|순서|위치|번호|대기\\s*시간|항목";
const MISSION_KO_SUBCOLLECTION = "단계|작업(?!실|복|장|대|화|물|자)|항목|노드";
/** Explicit enumeration of missions (or global queue) as top-level entities, never noun-adjunct/sub-entity/queue-position phrases. */
const EXPLICIT_MISSION_ENTITY_LIST = new RegExp(
  `(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:(?<![\\p{L}\\p{N}])(?:미션|대기\\s*열|큐))(?:들)?(?:\\s*(?:전체|모두|전부))?\\s*(?:목록|리스트)|(?:전체|모든|전부)\\s*(?:(?:실행\\s*중인|진행\\s*중인|대기\\s*중인|최근|취소된|실패한|완료된|현재)\\s*)?(?:(?<![\\p{L}\\p{N}])미션(?:들)?(?!의|\\s*(?:${MISSION_KO_SUBENTITY}))|대기\\s*열(?!\\s*(?:${MISSION_KO_QUEUE_BLOCKED_FOLLOW}))|(?<![\\p{L}\\p{N}])큐(?!\\s*(?:${MISSION_KO_QUEUE_BLOCKED_FOLLOW})))|(?<!${KO_DEMONSTRATIVE_MODIFIER})(?<![\\p{L}\\p{N}])미션(?:들)?\\s*(?:전체|모두|전부)(?!의|\\s*(?:${MISSION_KO_SUBENTITY}))|(?<!\\b(?:that|this|same|above)\\s+)\\b(?:missions?|queue)\\s+list\\b|\\b(?:list|show(?:\\s+me)?|get|view)\\s+(?:(?:a|the)\\s+list\\s+of\\s+)?(?:(?:all|every|each)\\s+(?:of\\s+)?)?(?:(?:the|my|our)\\s+)?(?:(?:single|recent|running|active|pending|failed|completed|canceled|cancelled|current|open|queued)\\s+)*(?:missions(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)|(?:mission\\s+)?queue(?!['’]|[\\s-]+(?:${MISSION_EN_QUEUE_BLOCKED_FOLLOW})\\b)\\b)|\\b(?:all\\s+(?:(?:of\\s+)?(?:the|my|our)\\s+)?(?:(?:recent|running|active|pending|failed|completed|canceled|cancelled|current|open|queued)\\s+)*missions(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b|(?:every|each)\\s+(?:(?:single|recent|running|active|pending|failed|completed|canceled|cancelled|current|open|queued)\\s+)*mission${EN_ENTITY_HEAD_END})|\\b(?:what|which|any)\\s+(?:(?:recent|running|active|pending|failed|completed|canceled|cancelled|current|open|queued)\\s+)*missions(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b`,
  "iu",
);
/** Global enumeration of task/job/run synonyms, admitted ONLY when not scoped to a specific mission. */
const UNSCOPED_TASK_RUN_LIST = new RegExp(
  `(?<!${KO_DEMONSTRATIVE_MODIFIER})(?<![\\p{L}\\p{N}])작업(?!실|복|장|대|화|물|자)(?:들)?(?:\\s*(?:전체|모두|전부))?\\s*(?:목록|리스트)|(?:전체|모든|전부)\\s*(?:(?:실행\\s*중인|진행\\s*중인|대기\\s*중인|최근|취소된|실패한|완료된|현재)\\s*)?(?<![\\p{L}\\p{N}])작업(?!실|복|장|대|화|물|자)(?!의|\\s*(?:${MISSION_KO_SUBENTITY}))|(?<!${KO_DEMONSTRATIVE_MODIFIER})(?<![\\p{L}\\p{N}])작업(?!실|복|장|대|화|물|자)(?:들)?\\s*(?:전체|모두|전부)(?!의|\\s*(?:${MISSION_KO_SUBENTITY}))|(?<!\\b(?:that|this|same|above)\\s+)\\b(?:tasks?|jobs?|runs?)\\s+list\\b|\\b(?:list|show(?:\\s+me)?)\\s+(?:(?:a|the)\\s+list\\s+of\\s+)?(?:(?:all|the|my|our|recent|running|active|pending|failed|completed|canceled|cancelled|current|open|queued)\\s+)*(?:tasks|jobs|runs)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b|\\b(?:all\\s+(?:(?:of\\s+)?(?:the|my|our)\\s+)?(?:(?:recent|running|active|pending|failed|completed|canceled|cancelled|current|open|queued)\\s+)*(?:tasks|jobs|runs)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b|(?:every|each)\\s+(?:(?:single|recent|running|active|pending|failed|completed|canceled|cancelled|current|open|queued)\\s+)*(?:task|job|run)${EN_ENTITY_HEAD_END})|\\b(?:what|which|any)\\s+(?:(?:recent|running|active|pending|failed|completed|canceled|cancelled|current|open|queued)\\s+)*(?:tasks|jobs|runs)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b`,
  "iu",
);
const MISSION_STATUS_QUALIFIED_ENTITY_KO = new RegExp(
  `(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:실행\\s*중인|진행\\s*중인|대기\\s*중인|최근|취소된|실패한|완료된)\\s*(?<![\\p{L}\\p{N}])미션(?:들)?(?!의|\\s*(?:${MISSION_KO_SUBENTITY}))`,
  "iu",
);
const MISSION_STATUS_QUALIFIED_JOB_KO = new RegExp(
  `(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:실행\\s*중인|진행\\s*중인|대기\\s*중인|최근|취소된|실패한|완료된)\\s*(?<![\\p{L}\\p{N}])작업(?!실|복|장|대|화|물|자)(?:들)?(?!의|\\s*(?:${MISSION_KO_SUBENTITY}))`,
  "iu",
);
const WORKFLOW_LIST_INTENT = new RegExp(
  `(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:워크플로우|파이프라인|자동화)(?:들)?(?:\\s*(?:전체|모두|전부))?\\s*(?:목록|리스트)|(?:전체|모든|전부)\\s*(?:(?:등록된|사용\\s*가능한)\\s*)?(?:워크플로우|파이프라인|자동화)(?:들)?(?!의|\\s*(?:${MISSION_KO_SUBENTITY}))|(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:워크플로우|파이프라인|자동화)(?:들)?\\s*(?:전체|모두|전부)(?!의|\\s*(?:${MISSION_KO_SUBENTITY}))|(?<!\\b(?:that|this|same|above)\\s+)\\b(?:workflows?|pipelines?|automations?)\\s+list\\b|\\b(?:list|show\\s+(?:me\\s+)?(?:a\\s+|the\\s+)?list\\s+of)\\s+(?:(?:all|the|my|our|available|registered)\\s+)*(?:workflows|pipelines|automations)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b|\\ball\\s+(?:(?:of\\s+)?(?:the|my|our)\\s+)?(?:(?:available|registered)\\s+)*(?:workflows|pipelines|automations)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b|\\b(?:every|each)\\s+(?:(?:available|registered)\\s+)*(?:workflow|pipeline|automation)${EN_ENTITY_HEAD_END}`,
  "iu",
);
const SMS_LIST_INTENT = new RegExp(
  `(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:문자(?!열|판|표|셋|코드|화)|아이메시지|아이메세지|메시지|메세지)(?:들)?(?:\\s*(?:전체|모두|전부))?\\s*(?:목록|리스트)|(?:전체|모든|전부)\\s*(?:(?:최근|미답장|답장\\s*대기)\\s*)?(?:문자(?!열|판|표|셋|코드|화)|아이메시지|아이메세지|메시지|메세지)(?:들)?(?!의|\\s*(?:내용|상세|세부|항목|이력|내역|기록))|(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:문자(?!열|판|표|셋|코드|화)|메시지|메세지)(?:들)?\\s*(?:전체|모두|전부)(?!의|\\s*(?:내용|상세|세부|항목|이력|내역|기록))|(?<!\\b(?:that|this|same|above)\\s+)\\b(?:sms|imessages?|text\\s+messages?|texts?|messages?)\\s+list\\b|\\b(?:list|show\\s+(?:me\\s+)?(?:a\\s+|the\\s+)?list\\s+of)\\s+(?:(?:all|the|my|our|recent|pending|unread|unanswered)\\s+)*(?:sms|imessages|text\\s+messages|texts|messages)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b|\\ball\\s+(?:(?:of\\s+)?(?:the|my|our)\\s+)?(?:(?:recent|pending|unread|unanswered)\\s+)*(?:sms|imessages|text\\s+messages|texts|messages)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b`,
  "iu",
);
const REMINDER_LIST_INTENT = new RegExp(
  `(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:리마인더|리마인드|알람|알림)(?:들)?(?:\\s*(?:전체|모두|전부))?\\s*(?:목록|리스트)|(?:전체|모든|전부)\\s*(?:(?:예정된?|잡힌|걸어\\s*둔?|활성)\\s*)?(?:리마인더|리마인드|알람|알림)(?:들)?(?!의|\\s*(?:내용|상세|세부|항목|이력|내역|기록))|(?<!${KO_DEMONSTRATIVE_MODIFIER})(?:리마인더|리마인드|알람|알림)(?:들)?\\s*(?:전체|모두|전부)(?!의|\\s*(?:내용|상세|세부|항목|이력|내역|기록))|(?<!\\b(?:that|this|same|above)\\s+)\\b(?:reminders?|alarms?)\\s+list\\b|\\b(?:list|show\\s+(?:me\\s+)?(?:a\\s+|the\\s+)?list\\s+of)\\s+(?:(?:all|the|my|our|active|pending|scheduled|upcoming)\\s+)*(?:reminders|alarms)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b|\\ball\\s+(?:(?:of\\s+)?(?:the|my|our)\\s+)?(?:(?:active|pending|scheduled|upcoming)\\s+)*(?:reminders|alarms)(?!['’]|[\\s-]+(?:${MISSION_EN_SUBENTITY})\\b)\\b|\\b(?:every|each)\\s+(?:(?:active|pending|scheduled|upcoming)\\s+)*(?:reminder|alarm)${EN_ENTITY_HEAD_END}`,
  "iu",
);

const READ_QUERY_CUE =
  /보여|알려|확인|조회|목록|리스트|상태|현황|진행|어디까지|어떻게|뭐\s*있|무엇|어떤|있어|있나|있니|있나요|끝났|됐어|됐나|결과|찾아|봐\s*줘|체크|다시|자세히|상세|더\s*보여|최근|대기|\b(?:show|list|get|check|view|status|state|progress|what(?:'s|s|\s+is|\s+are)?|which|any|how(?:'s|\s+is)?|done|finished|results?|recent|pending|open|active|details?|more|again)\b/i;

/** Additive follow-up markers for appending/adding to an active memory/calendar/reminder topic. */
const ADDITIVE_FOLLOWUP = /도\s*(?:추가|적어|넣어|저장|기록|남겨)|하나\s*더|\b(?:also|too|another(?:\s+one)?)\b/i;

/** Whole-sentence bare recheck/detail query without introducing a new subject noun. */
const BARE_READ_FOLLOWUP =
  /^(?:(?:아|어|음|응|네|예|그래|좋아|그냥|바로|지금|빨리|좀|제발)[,،]?\s+){0,2}(?:(?:다시|또|한\s*번\s*더|더|좀\s*더|자세히|상세히|상세하게)\s*){1,2}(?:확인|조회|보여|알려|봐|체크|요약)(?:\s*(?:해|해\s*줘|해\s*주세요|줘|주세요|부탁))?[.!?]?$|^(?:(?:please|just|ok(?:ay)?|can\s+you|could\s+you)[,]?\s+){0,2}(?:(?:check|show|list|view|get|tell\s+me)\s+(?:(?:it|that|them|more|details?)\s+)?(?:again|more|details?)|more\s+details?|details?\s+please|check\s+again|show\s+again|refresh|update(?:\s+me)?)[.!?]?$/iu;

/** Whole-sentence bare progress question for contextual mission status follow-ups. */
const BARE_PROGRESS_FOLLOWUP =
  /^(?:(?:아|어|음|응|네|예|그거|그것|그건|방금\s*거|지금|현재|다|아직)[,،]?\s+){0,2}(?:어디까지\s*(?:됐어|됐나|진행됐어|진행\s*중이야|왔어)|어떻게\s*(?:됐어|됐나|되고\s*있어)|끝났어|끝났나|완료됐어|진행\s*(?:상황|현황)\s*(?:어때|알려줘|보여줘)|상태\s*(?:어때|알려줘|보여줘)|how(?:'s|\s+is)\s+(?:it|that)\s+going|is\s+(?:it|that)\s+(?:done|finished)|any\s+update)[.!?]?$/iu;

/** Read-only historical/past-tense questions that must never trigger write approvals. */
const HISTORICAL_EN_QUESTION =
  /^(?:(?:hey|hi|please|tell\s+me|check|do\s+you\s+know)[,\s]+)*(?:(?:when|where|why|how|what(?:\s+time)?|which|who)\s+(?:did|was|were|has|have|had)\b|(?:did|has|have|had|was|were)\s+(?:you|i|we|they|it|the|my|that|this|[a-z0-9_.-]+)\b)|\b(?:check|tell\s+me|know|see)\s+(?:if|whether)\s+(?:you|i|we|they|it|the|my|that|this|[a-z0-9_.-]+)\b/i;
const HISTORICAL_KO_QUESTION =
  /(?:했어|했나|했니|했나요|했는지|됐어|됐나|됐니|됐나요|됐는지|보냈어|보냈나|보냈니|보냈나요|보냈는지|걸었어|걸었나|걸었는지|잡았어|잡았나|잡았는지|지웠어|지웠나|지웠는지|멈췄어|멈췄나|멈췄는지)(?:\s*(?:확인|조회|알려|보여|체크)(?:\s*(?:해\s*줘|해\s*주세요|줘|주세요))?)?\s*[.!?]?$|언제\s+[^\n]{0,40}(?:시작|실행|보냈|발송|답장|취소|등록|저장|걸었)/;
const KO_WRITE_IMPERATIVE_ENDING =
  /(?:실행|돌려|시작|재실행|취소|중단|멈춰|삭제|지워|꺼|답장|회신|보내|발송|전송|추가|등록|생성|잡아|걸어|맞춰|저장|기록|적어|남겨|기억\s*해\s*둬|메모\s*해)\s*(?:해\s*줘|해\s*주세요|줘|주세요|부탁|할게|하자|해라|둬)?[.!?]?$/;

/**
 * Information questions (wh-questions) ask about facts, so they never authorize a write. Requests phrased as
 * questions ("Can you run X?", "리마인더 걸어줄래?") are not wh-questions and stay requests; suggestion
 * idioms ("how about", "why don't you") are treated as requests too.
 */
const EN_INFO_WH = "what|when|where|which|who|whose|why|how";
const EN_INFO_AUX = "is|are|was|were|do|does|did|has|have|had|can|could|will|would|should|may|might|'s|'re|'d|'ll";
const EN_INFO_QUESTION = new RegExp(
  `^(?:(?:hey|hi|ok(?:ay)?|so|and|but|also|well|um)[,\\s]+)*(?:(?:${EN_INFO_WH})(?!\\s+about\\b)(?!\\s+(?:don'?t|not)\\b)(?:\\s+(?:time|date|many|much|long|often|far|kind|type|sort|version|status|one|ones|workflows?|missions?|jobs?|tasks?|reminders?|e-?mails?|messages?|files?))*\\s+(?:${EN_INFO_AUX})\\b|(?:who|which\\s+[a-z0-9_.-]+)\\s+(?:ran|started|canceled|cancelled|sent|created|added|triggered|executed)\\b|(?:how|what)\\s+to\\b)|\\b(?:tell\\s+me|do\\s+you\\s+know|can\\s+you\\s+(?:check|tell\\s+me)|could\\s+you\\s+(?:check|tell\\s+me))\\s+(?:${EN_INFO_WH}|if|whether)\\b`,
  "i",
);
const KO_WH_WORD = /(?<![\p{L}\p{N}])(?:뭐|무엇|무슨|언제|어디|왜|어떻게|몇|누가|누구|어느|어떤)/u;
const KO_QUESTION_ENDING = /(?:까요?|니|나요|냐|는지|지요?|죠)\s*\??\s*$|\?\s*$/u;
const KO_REQUEST_ENDING = /(?:줘|주세요|줄래요?|주실래요?|주겠어요?|주시겠어요?|부탁(?:해|해요|드려요|합니다)?)\s*[?.!]*\s*$/u;

/** Explicit rejection/discard clauses (stripped so rejected topic keywords do not self-trigger). */
const KO_DEMONSTRATIVE_REJECT =
  /(?:(?:방금|아까|이전|직전)(?:\s*(?:본|말한|실행한|돌린))?\s+)?(?:그거|그것|그건|그걸|그게|이거|이것|이건|이걸|이게|저거|저것|저건|저걸|저게|방금\s*거|아까\s*거|이전\s*거|(?:그|이|저)\s+[^\s,!.?]{1,20})\s*(?:말고는|말고|말구|아니라|아니고|빼고|제외하고|대신에?|그만두고|신경\s*쓰지\s*말고|잊고|무시하고)[,،]?\s*/giu;
const KO_DISMISS_REJECT =
  /(?:(?:그건|그거|그것은|이건|저건|(?:(?:그|이|저)\s+)?[^\s,!.?]{1,20}[은는])\s*됐고|(?<![\p{L}\p{N}])(?:다른\s*(?:얘기|이야기|주제)(?:인데|지만|야|로)?|딴\s*얘기(?:인데|지만|야|로)?)|^(?:(?:아니|아|그냥)\s+)?(?:됐고|됐어(?:요)?)[,،.!?]+)[,،]?\s*/giu;
const KO_DOMAIN_REJECT =
  /(?<![\p{L}\p{N}])(?:(?:실행\s*중인|대기\s*중인|등록된|최근|전체)\s+)?(?:미션|작업|워크플로우|파이프라인|문자|메시지|메세지|리마인더|알람|알림|메일|이메일|브리핑|승인|일정|회의|메모|노트|파일)(?:\s*(?:목록|리스트|상태|현황|이력|내역|기록|카드|실행|취소|조회|확인|답장|등록|추가|설정|예약|발송|전송|보기))?[이가은는을를]?\s+(?:말고는|말고|말구|아니라|아니고)[,،]?\s*/giu;
const KO_ENTITY_REJECT =
  /\b(?:m|sms|rem)_[A-Za-z0-9_-]+(?:\s+(?:상태|목록|건|거|미션|문자|리마인더))?[이가은는을를]?\s+(?:말고는|말고|말구|아니라|아니고)[,،]?\s*/giu;
const KO_SINGLE_TOKEN_REJECT =
  /(?<![\p{L}\p{N}])[^\s,!.?]{1,40}(?<!지)\s+(?:말고는|말고|말구|아니라|아니고)[,،]?\s*/giu;
const EN_REJECT_TARGET =
  "(?:the\\s+(?:last|previous|above)(?:\\s+[a-z0-9_.-]+)?|(?:(?:the|my|that|this)\\s+)?(?:missions?|tasks?|jobs?|runs?|workflows?|pipelines?|sms|text(?:\\s+message)?s?|messages?|reminders?|alarms?|e-?mails?|briefings?|approvals?|interactions?|calendars?|events?|meetings?|schedules?|notes?|memos?|memory|files?)|that|it|this)";
const EN_TOPIC_REJECT = new RegExp(
  `(?<!\\b(?:don'?t|do\\s+not|never)\\s+)\\b(?:(?:never\\s*mind|nevermind|forget|skip|ignore|drop|scratch|disregard)(?:\\s+about)?\\s+${EN_REJECT_TARGET}|(?:instead\\s+of|other\\s+than|aside\\s+from|apart\\s+from|not)\\s+${EN_REJECT_TARGET}|never\\s*mind|nevermind)(?:\\s*[,;:.!?-]+\\s*|\\s+(?:and|but)\\s+|\\s+|$)`,
  "gi",
);

/** Standalone queue term ("큐") bounded on both ends so it never matches "바비큐", "큐도시락", or "당구 큐". */
const QUEUE_KO_TERM =
  "(?<![\\p{L}\\p{N}])큐(?:(?:에는|에서도|에서|에만|에도|에|를|가|는|도|의|만)(?=$|[\\s.,!?])|\\s*(?:상태|목록|확인|보여|알려|비어|비었|대기|작업|미션|진행|현황|어때)|(?=$|[.,!?]))";
const QUEUE_KO_GLOBAL_TERM = new RegExp(
  `(?<![\\p{L}\\p{N}])큐(?!\\s*(?:${MISSION_KO_QUEUE_BLOCKED_FOLLOW}|(?:에(?:\\s*(?:있는|남은|대기\\s*중인|들어\\s*있는))?|의)\\s*(?:${MISSION_KO_SUBCOLLECTION})))(?:(?:에는|에서도|에서|에만|에도|에|를|가|는|도|의|만)(?=$|[\\s.,!?])|\\s*(?:상태|목록|확인|보여|알려|비어|비었|대기|작업|미션|진행|현황|어때)|(?=$|[.,!?]))`,
  "u",
);
const RUNNING_KO_PHRASE =
  "(?:(?:뭐|무엇|지금|현재|작업|미션|워크플로우)\\S*(?:\\s+\\S+){0,2}\\s+돌아가|(?<![\\p{L}\\p{N}])돌아가는\\s*(?:작업|미션|거|것|게|일|워크플로우)|(?<![\\p{L}\\p{N}])돌고\\s*있)";
const RUNNING_KO_EXPLICIT_GLOBAL =
  "(?:(?:뭐|무엇|지금|현재|미션)\\S*(?:\\s+\\S+){0,2}\\s+돌아가|(?<![\\p{L}\\p{N}])돌아가는\\s*미션|(?<![\\p{L}\\p{N}])돌고\\s*있(?!는\\s*(?:단계|작업|항목|노드)))";

const MISSION_QUEUE_OR_RUNNING_GLOBAL = new RegExp(
  `대기\\s*열(?!\\s*(?:${MISSION_KO_QUEUE_BLOCKED_FOLLOW}|(?:에(?:\\s*(?:있는|남은|대기\\s*중인|들어\\s*있는))?|의)\\s*(?:${MISSION_KO_SUBCOLLECTION})))|${QUEUE_KO_GLOBAL_TERM.source}|${RUNNING_KO_EXPLICIT_GLOBAL}|(?<!\\b(?:${MISSION_EN_SUBCOLLECTION_AFTER_IN_QUEUE})\\s+(?:in|inside|within|from|on)\\s+(?:the\\s+|a\\s+)?)\\bqueue(?!['’]|[\\s-]+(?:${MISSION_EN_QUEUE_BLOCKED_FOLLOW})\\b)\\b|\\b(?:what(?:'s|s|\\s+is|\\s+are)|anything|everything|something)\\s+(?:currently\\s+|still\\s+|right\\s+now\\s+)?queued\\b|\\bmissions\\s+(?:are|is|were)\\s+(?:running|queued|in\\s+progress)\\b`,
  "iu",
);
const UNSCOPED_TASK_RUNNING_OR_QUEUED = new RegExp(
  `\\b(?:jobs|tasks|runs)\\s+(?:are|is|were)\\s+(?:running|queued|in\\s+progress)\\b|(?:(?<![\\p{L}\\p{N}])돌아가는\\s*(?:작업(?!실|복|장|대|화|물|자)|거|것|게|일)|(?:작업|워크플로우)\\S*(?:\\s+\\S+){0,2}\\s+돌아가)`,
  "iu",
);
const MISSION_CORE_DOMAIN = new RegExp(
  `미션|대기\\s*열|${QUEUE_KO_TERM}|실행\\s*(?:중|이력|내역|기록)|${RUNNING_KO_PHRASE}|진행\\s*(?:중|상황|현황)|\\b(?:missions?|queue|queued|running)\\b`,
  "iu",
);
const STANDALONE_STATUS_OR_LIST =
  /^(?:(?:지금|현재)\s+)?(?:상태|목록)(?:\s*(?:보여|알려|확인|조회|어때|어떻게|체크)(?:\s*(?:줘|주세요))?)?[.!?]?$/;
const MISSION_STATUS_DOMAIN = new RegExp(
  `미션|(?<![\\p{L}\\p{N}])작업(?!실|복|장|대|화|물|자)|돌린|${RUNNING_KO_PHRASE}|실행\\s*(?:중|한)|\\b(?:missions?|tasks?|jobs?|runs?)\\b`,
  "iu",
);
const MISSION_STATUS_QUERY =
  /상태|진행|단계|어디까지|어떻게\s*됐|끝났|완료|결과|실패|성공|확인|조회|보여|알려|자세히|상세|\b(?:status|progress|steps?|finished|done|results?|details?|check|how)\b/i;
const WORKFLOW_ONLY_DOMAIN = /워크플로우|파이프라인|자동화|\b(?:workflows?|pipelines?|automations?)\b/i;
const WORKFLOW_LIST_DOMAIN =
  /워크플로우|파이프라인|자동화|등록된\s*(?:작업|기능|목록|워크플로우|자동화)|돌릴\s*수\s*있|실행할\s*수\s*있|할\s*수\s*있는\s*(?:작업|자동화|워크플로우)|사용\s*가능한\s*(?:작업|자동화|워크플로우)|\b(?:workflows?|pipelines?|automations?|available\s+(?:workflows?|jobs?|tasks?)|registered\s+(?:workflows?|jobs?|tasks?)|what\s+(?:workflows?|jobs?|tasks?)\s+(?:can|are)|what\s+can\s+(?:you|i)\s+run)\b/i;
const WORKFLOW_AVAILABILITY_QUESTION =
  /실행할\s*수\s*있|돌릴\s*수\s*있|\bwhat\s+(?:(?:workflows?|jobs?|tasks?)\s+)?can\s+(?:you|i)\s+run\b/i;
const WORKFLOW_MISSION_DOMAIN = /워크플로우|미션|(?<![\p{L}\p{N}])작업(?!실|복|장|대|화|물|자)|파이프라인|자동화|\b(?:workflows?|missions?|pipelines?|jobs?|tasks?|automations?)\b/iu;
/**
 * English action verbs only count in verb position. A determiner/possessive before them ("the start", "a run",
 * "its end") or a compound-noun head after them ("start time", "run history", "end date") is a noun use.
 */
const EN_NOUN_DETERMINER =
  "a|an|the|this|that|these|those|my|your|its|our|their|his|her|last|previous|next|first|recent|failed|completed|current|scheduled|planned|each|every|any|no|of";
const EN_NOUN_COMPOUND_HEAD = "time|times|date|dates|point|button|commands?|logs?|history|count|status|ids?|records?|page|script|screen|menu|of|reasons?|details?|duration|timestamp|results?";
function enVerbUse(verbs: string): string {
  return `(?<!\\b(?:${EN_NOUN_DETERMINER})\\s+|'s\\s+)\\b(?:${verbs})\\b(?!\\s+(?:${EN_NOUN_COMPOUND_HEAD})\\b)`;
}
const RUN_ACTION = new RegExp(
  `실행\\s*(?:해|하|요청|부탁|시켜|하자|할게|좀|을\\s*(?:요청|부탁|해))|돌려|돌리(?!\\s*고\\s*있)|시작\\s*(?:해|하|부탁)|수행\\s*(?:해|하)|가동\\s*(?:해|하)|재실행(?!\\s*(?:이력|기록|내역|여부|시간|시각|횟수|결과))|다시\\s*(?:돌려|돌리|실행|시도)|(?<![\\p{L}\\p{N}])런\\s*(?:해|시켜)|${enVerbUse("run|execute|start|launch|trigger|rerun|re-run|retry|kick\\s*off")}`,
  "iu",
);
const IMPERATIVE_RUN_ACTION = new RegExp(
  `실행\\s*(?:해|요청|부탁|시켜|하|을\\s*(?:요청|부탁|해))|돌려|시작\\s*(?:해|하)|재실행|${enVerbUse("execute|launch|trigger|rerun|re-run|retry|kick\\s*off")}`,
  "iu",
);
const CANCEL_ACTION = new RegExp(
  `취소(?!\\s*된)|중단(?!\\s*된)|멈춰|멈추|중지(?!\\s*된)|정지(?!\\s*된)|그만|종료(?!\\s*된)|스톱|캔슬|철회|${enVerbUse("cancel|stop|abort|halt|kill|terminate|end")}`,
  "iu",
);

const SMS_STRONG_DOMAIN =
  /(?<![\p{L}\p{N}])문자(?!열|판|표|셋|코드|화)|아이메시지|아이메세지|답장\s*대기|미답장|문온|\b(?:sms|imessage|text\s+messages?|text\s+from|text\s+back|texts|(?:my|the|her|his|their|[a-z]+'s)\s+text(?!\s+(?:file|doc|document)))\b/iu;
const SMS_GENERIC_DOMAIN = /메시지|메세지/i;
const NON_SMS_MESSAGE_QUALIFIER = /이메일|메일|슬랙|오류|에러|로그|커밋|\b(?:e-?mails?|gmail|mail|slack|error|log|commit)\b/i;
const EMAIL_EXPLICIT = /이메일|메일|지메일|\b(?:e-?mails?|gmail|mail)\b/i;
const SMS_REPLY_ACTION =
  /답장\s*(?:해(?!야\s*할)|보내|전송|발송|써|부탁|남겨|할게|하자|줘|주세요)|회신\s*(?:해(?!야\s*할)|보내|전송|발송|부탁|줘|주세요)|(?:보내|전송|발송|(?<![\p{L}\p{N}])써|전해)\s*(?:줘|주세요|라|자|볼게|부탁|해)|(?<!\b(?:a|the|for|any|no)\s+)\b(?:reply|respond|text\s+back)\b|\bsend\s+(?:a\s+)?(?:reply|response|text|sms|message)\b/iu;
const REPLY_INHERENT =
  /답장\s*(?:해(?!야\s*할)|보내|전송|발송|써|부탁|남겨|할게|하자|줘|주세요)|회신\s*(?:해(?!야\s*할)|보내|전송|발송|부탁|줘|주세요)|(?<!\b(?:a|the|for|any|no)\s+)\b(?:reply|respond|text\s+back)\b/i;

const BRIEFING_STRONG =
  /브리핑|(?<!기상|태풍|호우|폭염|한파|대설|강풍|지진|해일|화재|미세먼지)(?<!(?:기상|태풍|호우|폭염|한파|대설|강풍|지진|해일|화재|미세먼지)\s)경보|얼럿|특이\s*사항|운영\s*(?:요약|현황|상태|보고)|아침\s*(?:요약|보고)|오늘\s*(?:요약|현황|보고)|일일\s*(?:요약|보고)|24시간|전체\s*(?:요약|현황)|(?:오늘|최근|운영|시스템|현재|24시간)\S*(?:\s+\S+){0,3}\s+(?:이상\s*없|문제\s*없)|\bbriefing\b|\bdigest\b|\brecap\b|\b(?:ops|open|unresolved|active|system|any)\s+alerts?\b|\b(?:daily|morning|today'?s|ops|status|system)\s+(?:summary|report|update|overview)\b|\banything\s+(?:urgent|wrong)\b/i;
const SUMMARY_CUE = /요약|\bsummar(?:y|ize)\b/i;
const DOC_MEDIA_REF = /문서|파일|첨부|사진|이미지|pdf|음성|녹음|기사|링크|메일|이메일|\b(?:document|file|attachment|photo|image|audio|transcript|article|text|e-?mail)\b/i;
const OPS_TIME_CUE = /오늘|아침|어제|최근|하루|미션|문자|경보|운영|\b(?:today|morning|recent|daily|ops|mission|sms)\b/i;

const INTERACTION_DOMAIN =
  /승인|결재|입력\s*대기|대기\s*(?:카드|요청|승인|입력)|인터랙션|(?:승인|대기|입력|선택지)\s*카드|처리할\s*(?:요청|승인|카드)|확인할\s*(?:요청|승인|카드)|\b(?:approvals?|pending\s+(?:approvals?|requests?|inputs?|cards?)|interactions?|waiting\s+input|input\s+requests?)\b/i;

const REMINDER_EXPLICIT = /리마인더|리마인드|알람|알림|\b(?:reminders?|alarms?)\b/i;
const REMINDER_LIST_DOMAIN =
  /리마인더|리마인드|알람|예정된?\s*알림|잡힌\s*알림|걸어\s*둔?\s*알림|알림\s*(?:목록|리스트|뭐\s*있|확인|보여|조회|있어|있나|있니)|\b(?:reminders?|alarms?|scheduled\s+(?:alerts?|notifications?))\b/i;
const REMINDER_ADD_VERB =
  /(?<![\p{L}\p{N}])걸(?:어(?!\s*둔)|(?=\s|$))|맞춰(?!\s*둔)|맞추|추가(?!\s*된)|등록(?!\s*된)|생성(?!\s*된)|만들|설정(?!\s*된)|잡아(?!\s*둔)|예약(?!\s*된)|챙겨|깨워|잊지\s*않게|잊지\s*말|\b(?:add|create|set|schedule|remind|alert|notify|ping|wake)\b/iu;
const REMINDER_REQUEST_PHRASE = /해\s*줘|해\s*주세요|부탁/;
const REMINDER_TIME_LOCATIVE =
  /\d+\s*(?:분|시간|초|일)\s*(?:뒤|후|있다가)|(?:\d{1,2}\s*시(?:\s*\d{1,2}\s*분)?|아침|점심|저녁|밤|오전|오후)\s*에|\b(?:in\s+\d+\s*(?:min(?:ute)?s?|hours?|hrs?|days?)|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i;
const REMINDER_NOTIFY_VERB =
  /알려\s*줘|알려\s*주세요|알림|알람|챙겨|깨워|잊지\s*않게|잊지\s*말|기억\s*시켜|\b(?:remind|alert|notify|ping|wake)\b/i;
const REMINDER_ENGLISH_PHRASE = /\b(?:remind\s+me|set\s+(?:an?\s+)?(?:reminder|alarm)|don'?t\s+let\s+me\s+forget)\b/i;
const REMINDER_CANCEL_ACTION =
  /취소(?!\s*된)|삭제(?!\s*된)|지워(?!\s*진)|지우|(?<![\p{L}\p{N}])꺼(?:\s*(?:줘|주세요|라|자|버려)|$|[.,!?])|해제(?!\s*된)|없애|중단(?!\s*된)|그만|치워|(?<![\p{L}\p{N}])빼(?:\s*(?:줘|주세요|라|자|버려)|$|[.,!?])|\b(?:cancel|delete|remove|clear|stop|dismiss|turn\s+off)\b/iu;

const CALENDAR_EXPLICIT = /캘린더|달력|일정|스케줄|\b(?:calendar|events?|schedules?|appointments?)\b/i;
const CALENDAR_DOMAIN = /캘린더|달력|일정|스케줄|약속|미팅|회의|\b(?:calendar|events?|schedules?|meetings?|appointments?)\b/i;
const CALENDAR_CREATE_ACTION =
  /추가(?!\s*된)|등록(?!\s*된)|만들|생성(?!\s*된)|잡아(?!\s*둔)|잡을|넣어(?!\s*둔)|올려(?!\s*둔)|기록\s*해|적어(?!\s*둔)|기입|예약(?!\s*된)|설정(?!\s*된)|\b(?:create|add|book|put|set\s+up|make)\b|(?<!\b(?:my|the|our|your|a|this|that|today'?s|tomorrow'?s|daily|weekly)\s+)\b(?:schedule|plan)\b/i;

const EMAIL_SEND_ACTION =
  /(?:보내|발송|전송|(?<![\p{L}\p{N}])써|작성|전달|부쳐)\s*(?:줘|주세요|라|자|볼게|부탁|해|할게)|(?:발송|전송|작성|전달)\s*(?:해|요청|부탁)|답장\s*(?:해(?!야\s*할)|보내|전송|발송|써|부탁)|회신\s*(?:해(?!야\s*할)|보내|전송|발송|써|부탁)|\b(?:send|compose|forward|write)\b|(?:^|(?:please|can\s+you|could\s+you|go\s+ahead\s+and)\s+)(?:email|mail|reply\s+to|respond\s+to)\b/iu;

const MEMORY_DOMAIN = /메모리|메모|노트|기록|기억|마크다운|\b(?:memory|memo|notes?|journal|markdown|remember)\b/i;
const MEMORY_EXPLICIT = /메모리|메모|노트|마크다운|\b(?:memory|memo|notes?|journal|markdown)\b/i;
const MEMORY_WRITE_ACTION =
  /기록\s*(?:해(?!야\s*할)|남겨|해\s*줘|해\s*둬)|저장(?!\s*된)|적어(?!\s*둔)|추가(?!\s*된)|남겨(?!\s*둔)|기억\s*(?:해\s*(?:둬|두|줘|주세요|놓|놔))|메모\s*(?:해(?!야\s*할)|남겨)|(?<![\p{L}\p{N}])써\s*(?:둬|줘)|반영(?!\s*된)|업데이트(?!\s*된)|제안(?!\s*된)|보관(?!\s*된)|\b(?:save|store|append|add|write|keep|propose|update|jot\s+down)\b|(?<!\b(?:a|the|my|this|that|old|new|hospital|medical|error|system)\s+)\b(?:record|log)\b/iu;
const MEMORY_REMEMBER_WRITE = /(?<!\b(?:do|did|can|could|would)\s+you\s+)\bremember\b/i;

const BARE_ACTION_PREFIX = "(?:(?:아|어|음|응|네|예|그래|좋아|그냥|바로|지금|빨리|어서|좀|제발|다시|또|please|just|now|go\\s+ahead(?:\\s+and)?|ok(?:ay)?|yes|yep)[,،]?\\s+){0,2}";
const BARE_ACTION_SUFFIX = "(?:\\s*(?:해|해\\s*줘|해\\s*주세요|해라|부탁|부탁해|부탁해요|할게|할래|줘|주세요|again|please|now))?[.!?]?$";

function compileBareAction(actionPattern: string): RegExp {
  return new RegExp(`^${BARE_ACTION_PREFIX}(?:${actionPattern})${BARE_ACTION_SUFFIX}`, "iu");
}

const BARE_RUN = compileBareAction("실행|돌려|돌리|시작|재실행|시도|run|execute|start|rerun|re-run|retry|try");
const BARE_CANCEL = compileBareAction("취소|중단|멈춰|멈추|중지|정지|그만|종료|스톱|캔슬|cancel|stop|abort|halt|kill");
const BARE_REMINDER_CANCEL = compileBareAction("취소|삭제|지워|지우|꺼|해제|없애|중단|그만|치워|cancel|delete|remove|clear|stop|dismiss");
const BARE_REMINDER_ADD = compileBareAction("걸어|맞춰|추가|등록|생성|만들|설정|add|create|set|remind");
const BARE_CALENDAR_CREATE = compileBareAction("추가|등록|만들|생성|잡아|넣어|올려|예약|create|add|schedule|book");
const BARE_SEND = compileBareAction("답장|회신|보내|발송|전송|reply|respond|send");
const BARE_MEMORY_WRITE = compileBareAction("기록\\s*해|저장|적어|추가|남겨|기억\\s*해|메모\\s*해|반영|업데이트|save|store|record|append|add|write|remember");
const ALL_BARE_ACTIONS = [BARE_RUN, BARE_CANCEL, BARE_REMINDER_CANCEL, BARE_REMINDER_ADD, BARE_CALENDAR_CREATE, BARE_SEND, BARE_MEMORY_WRITE];

type Topic = "mission" | "workflow" | "sms" | "briefing" | "interaction" | "reminder" | "calendar" | "email" | "memory";

/** Explicit target identities a turn can name and a later reference can bind to. */
interface TargetSet {
  missionIds: string[];
  smsIds: string[];
  reminderIds: string[];
  /** Exact-cased registered workflow IDs unambiguously named in the active turn. */
  workflowIds: string[];
  emails: string[];
  mdFiles: string[];
}
type TargetKind = keyof TargetSet;

/**
 * Thread state: the active topic and the targets bound to it. It is the result of folding prior user turns with
 * advanceThreadState(); a topic switch, rejection ("그거 말고") or unrelated turn replaces or clears it.
 */
interface ThreadState extends TargetSet {
  topics: Set<Topic>;
}

const EMPTY_STATE: ThreadState = {
  topics: new Set(),
  missionIds: [],
  smsIds: [],
  reminderIds: [],
  workflowIds: [],
  emails: [],
  mdFiles: [],
};

/**
 * A reference mention in one turn.
 * - pronoun: "그거", "it", "that" (bare) — refers to the active topic's target or a listed item.
 * - ordinal: "첫 번째 거", "the first one" — positional pick from what the thread showed.
 * - demonstrative: "그 미션", "that mission", "the same file" — a specific entity the thread already named.
 *   It must resolve to a bound target; otherwise the request is rejected and the user is asked for the ID.
 * - recency: "방금 돌린 작업", "the last reminder" — resolvable from stored history even in a fresh thread.
 * domain is null for generic heads ("거", "one") and for bare pronouns.
 */
type RefKind = "pronoun" | "ordinal" | "demonstrative" | "recency";
interface Reference {
  kind: RefKind;
  domain: Topic | null;
  plural: boolean;
  possessive?: boolean;
}

/** Everything the boundary needs to know about one user turn. */
interface TurnAnalysis extends TargetSet {
  /** Text after removing explicitly rejected clauses. */
  text: string;
  rejectedPrior: boolean;
  topics: Set<Topic>;
  references: Reference[];
  bareFollowup: boolean;
  foreignSubject: boolean;
  historical: boolean;
  /** False for historical and wh-information questions: nothing in this turn may authorize a write. */
  allowsWrite: boolean;
}

const DOMAIN_NOUNS: readonly (readonly [Topic, RegExp])[] = [
  ["workflow", /^(?:워크플로우|파이프라인|자동화|workflows?|pipelines?|automations?)(?![a-z])/iu],
  ["mission", /^(?:미션|작업(?!실|복|장|대|화|물|자)|missions?|tasks?|jobs?|runs?)(?![a-z])/iu],
  ["sms", /^(?:문자(?!열|판|표|셋|코드|화)|메시지|메세지|sms|texts?|messages?)(?![a-z])/iu],
  ["reminder", /^(?:리마인더|알림|알람|reminders?|alarms?)(?![a-z])/iu],
  ["email", /^(?:이메일|메일|주소|e-?mails?|mails?|address(?:es)?|recipients?)(?![a-z])/iu],
  ["memory", /^(?:파일|노트|메모|files?|notes?|memos?)(?![a-z])/iu],
  ["calendar", /^(?:일정|회의|약속|미팅|events?|meetings?|appointments?)(?![a-z])/iu],
  ["briefing", /^(?:브리핑|briefings?|digests?)(?![a-z])/iu],
  ["interaction", /^(?:승인|카드|approvals?|cards?)(?![a-z])/iu],
];
/** Generic heads that keep a determiner phrase anaphoric ("그 거", "that one"). */
const GENERIC_HEAD = /^(?:(?:거|것)(?:[에을를은는이가도만의]|으로|로|에서|에게)?|건|걸|게|항목\S*|목록\S*|리스트\S*|중(?:에|에서)?|ones?|things?|items?|stuff|lists?)$/iu;
/** Korean words after 그/이/저 that are not an entity ("그 다음", "이 정도") — no mention at all. */
const KO_NON_ENTITY_HEAD = /^(?:다음|후|뒤|때|전|동안|정도|날|사이|외|밖|이상|이하|즉시|대로)/u;
/** A Korean predicate, not a noun, follows ("첫 번째 실행해줘"). */
const KO_PREDICATE_TOKEN = /(?:줘|주세요|해|해요|했\S*|하고|하자|됐\S*|있\S*|없\S*|봐|라)$/u;
/** English closed-class words after that/this: the demonstrative is a bare pronoun ("show me that again"). */
const EN_PRONOUN_FOLLOWER =
  /^(?:again|please|now|too|also|to|for|from|in|into|on|at|with|by|is|isn'?t|was|wasn'?t|are|were|will|would|should|can|could|has|had|did|does|do|done|finished|up|out|off|back|instead|and|or|but|then|as|right|there|here|so|if|when|after|before|anymore|later|already|soon|first|yet|over|me|us|him|her|them|it|looks?|seems?|went|happened|worked|works?|failed|fails?|ran|runs?|started|starts?|ended|ends?)$|ly$/i;
/** Subject pronoun after "that": a complementizer ("remember that I ..."), not a reference. */
const EN_SUBJECT_PRONOUN = /^(?:i|you|we|they|he|she|it|there|i'm|it's|we're|they're|you're)$/i;
function domainOf(token: string): Topic | null {
  for (const [topic, re] of DOMAIN_NOUNS) if (re.test(token)) return topic;
  return null;
}

function isEnglishPluralDomainToken(token: string): boolean {
  return /^[a-z]/i.test(token) && /s$/i.test(token) && !/'s$/i.test(token) && !/^(?:sms|address)$/i.test(token);
}

const MISSION_ID_SINGLE = /\bm_[A-Za-z0-9_-]+\b/i;
const EN_LEADING_SCOPE_MODIFIER = /^(?:within|in|inside|for|of|from|under|on|regarding|about|as\s+for)\b/i;
const KO_LEADING_SCOPE_MODIFIER = /(?:의|에서|안에서|내에서|안의|내의|에\s*대해(?:서)?|에\s*대한)\s*$/u;
const EN_INDEPENDENT_CLAUSE_SPLIT =
  /(?:,\s*|\s+)(?:and\s+then|and|then|plus)\s+(?=(?:also\s+|please\s+|just\s+)?(?:show|list|get|view|check|tell|display|find|fetch|what|which|any)\b)/gi;
const KO_INDEPENDENT_CLAUSE_SPLIT =
  /(?:(?:(?:보여|알려|확인해|조회해|취소해|실행해)\s*주|하|알려|확인하|조회하|취소하|실행하)고(?:서)?|하고서|그리고(?:\s*나서)?)\s+/gu;
const COMMA_INDEPENDENT_RIGHT =
  /^(?:(?:and|but|also|then|please|just|그리고|또)\s+)*(?:show|list|get|view|check|tell|display|find|fetch|what|which|any|전체|모든|미션|대기\s*열|큐|목록)/iu;

function isScopedMissionContainer(text: string): boolean {
  return SCOPED_MISSION_CONTAINER_EN.test(text) || SCOPED_MISSION_CONTAINER_KO.test(text);
}

/**
 * Split a multi-clause request into independent clauses while keeping single-verb scope modifiers
 * ("Within that mission, show the queue") and coordinated objects ("Show the queue and status of m_a") intact.
 */
function splitIndependentClauses(text: string): string[] {
  const coarse = text
    .split(/[;!?]+\s+/u)
    .flatMap((part) => part.split(EN_INDEPENDENT_CLAUSE_SPLIT))
    .flatMap((part) => part.split(KO_INDEPENDENT_CLAUSE_SPLIT))
    .map((part) => part.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const part of coarse) {
    const pieces = part.split(/,\s+/u);
    let current = pieces[0]?.trim() ?? "";
    for (let i = 1; i < pieces.length; i++) {
      const next = pieces[i]?.trim() ?? "";
      if (!next) continue;
      if (
        !EN_LEADING_SCOPE_MODIFIER.test(current)
        && !KO_LEADING_SCOPE_MODIFIER.test(current)
        && COMMA_INDEPENDENT_RIGHT.test(next)
      ) {
        if (current) out.push(current);
        current = next;
      } else {
        current = `${current}, ${next}`;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

interface MissionClauseSummary {
  hasIndependentGlobalList: boolean;
  clearsTrailingMissionScope: boolean;
  hasScopedMissionTurn: boolean;
}

/**
 * Model clause-level mission ownership and target inheritance across independent clauses:
 * - A clause naming a mission ID, container, demonstrative, or pronoun/possessive under active mission scope
 *   is owned by that mission and never triggers global missions.list.
 * - In scoped mixed requests, global missions.list requires the unowned clause's object to explicitly name
 *   missions or the unscoped global queue (never queue adjectives, subcollections, or unscoped task lists).
 * - Tracks whether a trailing global-list clause cleared mission scope for subsequent thread turns.
 */
function evaluateMissionClauses(text: string, priorMissionIds: readonly string[]): MissionClauseSummary {
  const clauses = splitIndependentClauses(text);
  let hasScopedMissionInTurn = false;
  let hasIndependentGlobalList = false;
  let clearsTrailingMissionScope = false;

  for (const clause of clauses) {
    const scopedContext = hasScopedMissionInTurn || priorMissionIds.length > 0;
    const clauseMissionIds = extractRegexMatches(clause, MISSION_ID_ALL);
    const clauseRefs = extractReferences(clause).references;
    const hasMissionDemo = clauseRefs.some((r) => r.kind === "demonstrative" && r.domain === "mission");
    const hasScopedContainer = isScopedMissionContainer(clause);
    const isDirectlyScoped = clauseMissionIds.length > 0 || hasScopedContainer || hasMissionDemo;
    const hasPossessiveRef = clauseRefs.some((r) => r.possessive);
    const hasPronounOrMissionRef = clauseRefs.some(
      (r) => r.kind === "pronoun" || r.domain === "mission" || r.domain === null,
    );
    const isOwnedByContext = isDirectlyScoped || hasPossessiveRef || (scopedContext && hasPronounOrMissionRef);

    const isExplicitGlobalEntityOrQueue =
      (!hasScopedMissionInTurn && STANDALONE_LIST_ONLY.test(clause))
      || EXPLICIT_MISSION_ENTITY_LIST.test(clause)
      || (MISSION_STATUS_QUALIFIED_ENTITY_KO.test(clause) && READ_QUERY_CUE.test(clause))
      || MISSION_QUEUE_OR_RUNNING_GLOBAL.test(clause)
      || (!scopedContext && (
        UNSCOPED_TASK_RUN_LIST.test(clause)
        || UNSCOPED_TASK_RUNNING_OR_QUEUED.test(clause)
        || (MISSION_STATUS_QUALIFIED_JOB_KO.test(clause) && READ_QUERY_CUE.test(clause))
      ));

    const isGlobalListClause = !isOwnedByContext && isExplicitGlobalEntityOrQueue;
    if (isGlobalListClause) {
      hasIndependentGlobalList = true;
      clearsTrailingMissionScope = true;
      hasScopedMissionInTurn = false;
    } else if (isDirectlyScoped) {
      hasScopedMissionInTurn = true;
      clearsTrailingMissionScope = false;
    }
  }

  return {
    hasIndependentGlobalList,
    clearsTrailingMissionScope,
    hasScopedMissionTurn: hasScopedMissionInTurn,
  };
}

/**
 * True only when the text contains an independent, unscoped clause that explicitly enumerates global
 * missions or the global queue. A field, sub-collection, or queue position owned by one mission never qualifies.
 */
function hasIndependentGlobalMissionList(text: string, hasPriorBoundMission = false): boolean {
  return evaluateMissionClauses(text, hasPriorBoundMission ? ["_"] : []).hasIndependentGlobalList;
}

const SMS_ID_SINGLE = /\bsms_[A-Za-z0-9_-]+\b/i;
const REMINDER_ID_SINGLE = /\brem_[A-Za-z0-9_-]+\b/i;

function hasIndependentSiblingList(text: string, domain: "workflow" | "sms" | "reminder"): boolean {
  const re = domain === "workflow" ? WORKFLOW_LIST_INTENT : domain === "sms" ? SMS_LIST_INTENT : REMINDER_LIST_INTENT;
  for (const clause of splitIndependentClauses(text)) {
    if (domain === "sms" && SMS_ID_SINGLE.test(clause)) continue;
    if (domain === "reminder" && REMINDER_ID_SINGLE.test(clause)) continue;
    if (extractReferences(clause).references.some((r) => r.kind === "demonstrative" && r.domain === domain)) continue;
    if (re.test(clause)) return true;
  }
  return false;
}

function hasListIntentFor(text: string, domain: "mission" | "workflow" | "sms" | "reminder", scopedMission = false): boolean {
  switch (domain) {
    case "mission": {
      if (hasIndependentGlobalMissionList(text, scopedMission)) return true;
      if (scopedMission || isScopedMissionContainer(text)) return false;
      return UNSCOPED_TASK_RUN_LIST.test(text);
    }
    case "workflow":
      return hasIndependentSiblingList(text, "workflow");
    case "sms":
      return hasIndependentSiblingList(text, "sms");
    case "reminder":
      return hasIndependentSiblingList(text, "reminder");
  }
}

function headToken(raw: string | undefined): string | undefined {
  const token = raw?.replace(/^["'(\[「『]+|["'.,!?:;)\]」』]+$/g, "");
  return token ? token : undefined;
}

/**
 * Classify the head after a determiner. Returns a reference, "foreign" when it names a subject outside the
 * capability vocabulary ("that pizza" — a new subject, never a follow-up), or null when it is not a mention.
 */
function classifyHead(kind: RefKind, token: string | undefined, plural: boolean, bareKind: RefKind | null): Reference | "foreign" | null {
  if (!token) return bareKind ? { kind: bareKind, domain: null, plural } : null;
  const domain = domainOf(token);
  if (domain) {
    return {
      kind,
      domain,
      plural: plural || /^\S+들/u.test(token) || (kind !== "demonstrative" && isEnglishPluralDomainToken(token)),
    };
  }
  if (GENERIC_HEAD.test(token)) {
    return {
      kind: kind === "demonstrative" ? "pronoun" : kind,
      domain: null,
      plural: plural || /^\S+들/u.test(token) || (/^[a-z]/i.test(token) && /s$/i.test(token) && !/'s$/i.test(token)),
    };
  }
  if (/^[a-z]/i.test(token)) return EN_PRONOUN_FOLLOWER.test(token) ? (bareKind ? { kind: bareKind, domain: null, plural } : null) : "foreign";
  if (KO_NON_ENTITY_HEAD.test(token)) return null;
  if (KO_PREDICATE_TOKEN.test(token)) return bareKind ? { kind: bareKind, domain: null, plural } : null;
  return "foreign";
}

const KO_PRONOUN =
  /(?<![\p{L}\p{N}])(?:(?:그거|그것|이거|이것|저거|저것)(?:들)?|그게|그건|그걸|그대로|이게|이건|이걸|저게|거기|여기에|위에(?:서)?)(?:\s*(둘\s*다|셋\s*다|양쪽\s*다))?/gu;
const KO_STANDALONE_PLURAL_PREFIX =
  /^(?:(?:아|어|음|응|네|예|그래|좋아|그냥|바로|지금|빨리|어서|좀|제발)[,،]?\s*)*$/u;
const KO_PLURAL_COUNT_PRONOUN = /(?<![\p{L}\p{N}])(?:둘\s*다|셋\s*다|양쪽\s*다)/gu;
const KO_DEMONSTRATIVE =
  /(?<![\p{L}\p{N}])(그|이|저|해당|위|같은)\s+(?:(두|세|네|여러)\s*(?:개의?\s*|건의?\s*)?)?(\S+)(?:\s+(둘\s*다|셋\s*다|양쪽\s*다))?/gu;
const KO_CONVERSATION_DEMONSTRATIVE =
  /(?<![\p{L}\p{N}])(?:방금|아까|직전에?|앞서|이전에?)\s*(?:본|말한|말했던|봤던|언급한|보여\s*준)\s+(?:(두|세|네|여러)\s*(?:개의?\s*|건의?\s*)?)?(\S+)(?:\s+(둘\s*다|셋\s*다|양쪽\s*다))?/gu;
const KO_PRE_QUANTIFIED_DOMAIN = /(?<![\p{L}\p{N}])(?:두|세|네)\s*(?:개의?\s*|건의?\s*)?(\S+)/gu;
const KO_POST_QUANTIFIED_DOMAIN = /(?<![\p{L}\p{N}])(\S+)\s+(?:둘\s*다|셋\s*다|양쪽\s*다)/gu;
const KO_RECENCY =
  /(?<![\p{L}\p{N}])(?:방금|아까|직전에?|앞서|이전에?)(?:\s*(?:실행한|돌린|걸어\s*둔|보낸|등록한|만든|잡은|잡아\s*둔))?\s*(\S+)?/gu;
const KO_ORDINAL = /(?<![\p{L}\p{N}])(?:(?:첫|두|세|네|다섯)\s*번째|마지막)(?![\p{L}])(?:\s+(\S+))?/gu;
const EN_DEMONSTRATIVE = /(\S+\s+)?\b(that|this|these|those)\b(?!')(?:\s+(?:(two|three|four|five)\s+)?(\S+))?/gi;
const EN_PLURAL_QUANTIFIED_DOMAIN =
  /\b(?:both\s+(?:(?:of\s+)?(?:those|these|the)\s+)?|all\s+(?:of\s+)?(?:those|these)\s+|the\s+(?:two|three|four|five)\s+)([a-z]+)\b/gi;
const EN_PLURAL_PRONOUN =
  /\b(?:(?:both|all)\s+of\s+(?:them|those|these)(?!\s+[a-z])|both(?=\s*(?:$|[.,!?;)]|\b(?:please|now|again|too|immediately)\b)))/gi;
const EN_THE_PHRASE = /\bthe\s+(first|second|third|fourth|fifth|last|latest|previous|same|above)\b(?:\s+(\S+))?/gi;
const EN_PRONOUN = /\b(it|them)\b/gi;
const EN_POSSESSIVE_PRONOUN = /\b(its|their)\b((?:\s+[a-z][a-z0-9_-]*){1,4})?/gi;
const EN_POSSESSIVE_STOP =
  /^(?:is|are|was|were|will|would|should|can|could|has|have|had|do|does|did|in|on|at|for|from|of|with|by|to|and|or|then|plus|but|please|now|today|again)$/i;
const EN_POSSESSIVE_SHARED_HEAD =
  new RegExp(`^(?:${MISSION_EN_SUBENTITY}|contents?|body|sender|recipient|subject|title|time|date|schedule|reason|order|position|rank|depth|length|size|name|id|ids)$`, "i");
const EN_POSSESSIVE_MISSION_HEAD =
  /^(?:queue|queued|tasks?|subtasks?|jobs?|runs?|stages?|phases?|nodes?|attempts?|executions?|traces?)$/i;
const EN_POSSESSIVE_MODIFIER =
  /^(?:own|all|latest|last|next|first|current|recent|pending|running|active|failed|completed|canceled|cancelled|remaining|open|final|full|whole|total)$/i;

function classifyPossessiveFollow(det: string, tail: string | undefined): Reference | "foreign" | null {
  const plural = det.toLowerCase() === "their";
  if (!tail) return { kind: "pronoun", domain: null, plural, possessive: true };
  const words: string[] = [];
  for (const raw of tail.trim().split(/\s+/)) {
    const clean = raw.toLowerCase().replace(/^["'(\[]+|["'.,!?:;)\]]+$/g, "");
    if (!clean || EN_POSSESSIVE_STOP.test(clean)) break;
    words.push(clean);
  }
  if (!words.length) return { kind: "pronoun", domain: null, plural, possessive: true };
  if (words.length === 1 && words[0] === "own") return null;

  let recognizedDomain: Topic | null = null;
  let recognized = false;
  for (const w of words) {
    if (EN_POSSESSIVE_MODIFIER.test(w)) continue;
    if (w === "queued" || EN_POSSESSIVE_MISSION_HEAD.test(w)) {
      recognized = true;
      recognizedDomain = "mission";
      continue;
    }
    const d = domainOf(w);
    if (d) {
      recognized = true;
      if (recognizedDomain === null) recognizedDomain = d;
      continue;
    }
    if (EN_POSSESSIVE_SHARED_HEAD.test(w) || GENERIC_HEAD.test(w)) {
      recognized = true;
    }
  }
  if (!recognized) return "foreign";
  return { kind: "pronoun", domain: recognizedDomain, plural, possessive: true };
}

/** Extract reference mentions and whether a determiner introduced a subject outside the capability vocabulary. */
function extractReferences(text: string): { references: Reference[]; foreignSubject: boolean } {
  const references: Reference[] = [];
  let foreignSubject = false;
  const add = (r: Reference | "foreign" | null) => {
    if (r === "foreign") foreignSubject = true;
    else if (r) references.push(r);
  };

  for (const m of text.matchAll(KO_PRONOUN)) {
    const plural = /들(?:\s|$)/.test(m[0]) || Boolean(m[1]);
    add({ kind: "pronoun", domain: null, plural });
  }
  for (const m of text.matchAll(KO_PLURAL_COUNT_PRONOUN)) {
    const clauseBefore = text.slice(0, m.index ?? 0).split(/[,;.!?]/).pop() ?? "";
    if (KO_STANDALONE_PLURAL_PREFIX.test(clauseBefore.trim())) {
      add({ kind: "pronoun", domain: null, plural: true });
    }
  }
  for (const m of text.matchAll(KO_DEMONSTRATIVE)) {
    const det = m[1]!;
    const token = headToken(m[3]);
    const plural = Boolean(m[2]) || (Boolean(m[4]) && Boolean(token) && !/의$/u.test(token!));
    // "해당" alone ("해당 건") is anaphoric; 그/이/저 + predicate is not a mention.
    add(classifyHead("demonstrative", token, plural, det === "해당" ? "pronoun" : null));
  }
  for (const m of text.matchAll(KO_CONVERSATION_DEMONSTRATIVE)) {
    const token = headToken(m[2]);
    if (token && /^(?:그|이|저)$/.test(token)) continue;
    const plural = Boolean(m[1]) || (Boolean(m[3]) && Boolean(token) && !/의$/u.test(token!));
    add(classifyHead("demonstrative", token, plural, null));
  }
  for (const m of text.matchAll(KO_PRE_QUANTIFIED_DOMAIN)) {
    const token = headToken(m[1]);
    const domain = token ? domainOf(token) : null;
    if (domain) add({ kind: "demonstrative", domain, plural: true });
  }
  for (const m of text.matchAll(KO_POST_QUANTIFIED_DOMAIN)) {
    const token = headToken(m[1]);
    const domain = token && !/의$/u.test(token) ? domainOf(token) : null;
    if (domain) add({ kind: "demonstrative", domain, plural: true });
  }
  for (const m of text.matchAll(KO_RECENCY)) {
    const r = classifyHead("recency", headToken(m[1]), false, null);
    if (r !== "foreign") add(r); // "방금 문자 왔어?" is a recency read; "방금 배고파" is just an adverb.
  }
  for (const m of text.matchAll(KO_ORDINAL)) add(classifyHead("ordinal", headToken(m[1]), false, "ordinal"));

  for (const m of text.matchAll(EN_DEMONSTRATIVE)) {
    const before = m[1]?.trim().toLowerCase() ?? "";
    const det = m[2]!.toLowerCase();
    const plural = det === "these" || det === "those";
    const token = !plural && m[3] ? headToken(m[3]) : headToken(m[4]);
    const detSpanEnd = (m.index ?? 0) + (m[1]?.length ?? 0) + m[2]!.length;
    const beforePrecededByDet = before
      ? new RegExp(`\\b(?:${EN_NOUN_DETERMINER})\\s+${before.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+${det}\\b`, "i").test(text.slice(0, detSpanEnd))
      : false;
    const isRelativeClause =
      domainOf(before) !== null
      && (!token || domainOf(token) === null)
      && (beforePrecededByDet || !/^(?:run|text|e-?mail|mail|file|note|message|task|card|alarm|schedule|plan)$/i.test(before));
    if (det === "that" && (
      (token && EN_SUBJECT_PRONOUN.test(token))
      || /^(?:so|now|such|than|sure|think|know|say|said|mean|believe|hope|remember|note)$/.test(before)
      || isRelativeClause // relative clause: "the mission that failed", not imperative "run that workflow"
    )) continue;
    add(classifyHead("demonstrative", token, plural, "pronoun"));
  }
  for (const m of text.matchAll(EN_PLURAL_QUANTIFIED_DOMAIN)) {
    const token = headToken(m[1]);
    if (!token) continue;
    const domain = domainOf(token);
    if (domain && isEnglishPluralDomainToken(token)) {
      add({ kind: "demonstrative", domain, plural: true });
    } else if (GENERIC_HEAD.test(token) && /s$/i.test(token)) {
      add({ kind: "pronoun", domain: null, plural: true });
    }
  }
  for (const _ of text.matchAll(EN_PLURAL_PRONOUN)) add({ kind: "pronoun", domain: null, plural: true });
  for (const m of text.matchAll(EN_THE_PHRASE)) {
    const word = m[1]!.toLowerCase();
    const token = headToken(m[2]);
    const plural = Boolean(token && isEnglishPluralDomainToken(token));
    if (word === "same" || word === "above") add(classifyHead("demonstrative", token, plural, "pronoun"));
    else if (word === "last" || word === "latest" || word === "previous") add(classifyHead("recency", token, plural, "ordinal"));
    else add(classifyHead("ordinal", token, false, "ordinal"));
  }
  for (const m of text.matchAll(EN_PRONOUN)) add({ kind: "pronoun", domain: null, plural: m[1]!.toLowerCase() === "them" });
  for (const m of text.matchAll(EN_POSSESSIVE_PRONOUN)) add(classifyPossessiveFollow(m[1]!, m[2]));

  return { references, foreignSubject };
}

// Bare navigation commands have no registry capability. Match the action itself so that
// requests to send or schedule a message about a page still reach the planner.
export function requestsWebNavigation(text: string): boolean {
  const request = text.trim();
  return /^(?:please\s+)?(?:open|visit|navigate to)\s+(?:(?:[\w.-]+\s+){0,6}(?:page|website|site|browser)|https?:\/\/\S+|\[url\])[.!?]?$/iu.test(request)
    || /^(?:[\p{L}\p{N}.-]+\s+){0,4}(?:페이지|사이트|웹페이지|브라우저|링크|\[url\])(?:을|를)?\s*(?:열어|띄워|켜)(?:\s*(?:줘|주세요))?[.!?]?$/u.test(request);
}

// A URL or bare domain; a Korean particle may follow it ("example.net을").
const WEB_NAV_HOST = String.raw`https?:\/\/\S+|\[url\]|(?<![\p{L}\p{N}_.-])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|dev|app|ai|me|co|kr|jp|cn|tv|gg|xyz|info|gov|edu)(?:\/[^\s]*)?(?![a-z0-9_-])`;
const WEB_NAV_HOST_ALL = new RegExp(WEB_NAV_HOST, "giu");
// External-web cues: a URL or domain, a web/browser noun, or a well-known external site.
const WEB_NAV_EXTERNAL_CUE = new RegExp([
  WEB_NAV_HOST,
  "웹", "홈페이지", "사이트", "페이지", "브라우저", "인터넷", "링크",
  "네이버", "구글", "유튜브", "깃허브", "쿠팡", "인스타그램", "페이스북",
  String.raw`\b(?:web|website|homepage|site|page|browser|url|link|naver|google|youtube|github|daum|coupang|instagram|facebook)\b`,
].join("|"), "iu");
// Words that point at evoroute's own objects (or at calendar/mail capabilities) make the target ambiguous.
const WEB_NAV_INTERNAL_TARGET = /미션|워크플로우?|파이프라인|자동화|작업|승인|문자|리마인더|알림|브리핑|운영|현황|상태|목록|대시보드|캘린더|일정|메일|메모|기억|\b(?:missions?|workflows?|pipelines?|automations?|jobs?|tasks?|runs?|approvals?|interactions?|reminders?|sms|texts?|messages?|briefings?|status|list|dashboard|calendar|events?|g?mail|e-?mail|inbox|memory|notes?)\b/iu;
// A second clause ("and remind me ...", "그리고 ...") means this is not a bare navigation command.
const WEB_NAV_CLAUSE_JOIN = /[,;&]|(?:^| )(?:and|then|also|plus|그리고|및|그다음|다음에)(?: |$)|\S(?:하고|해서|하고서)(?: |$)/iu;
const WEB_NAV_KO = /^(?<target>\S+(?: \S+){0,5}?) ?(?:을|를|에|으로|로)? ?(?:열어|띄워|켜|접속해|이동해|들어가)(?: ?(?:줘|주세요|줘요|줄래|봐|봐줘|볼래))?$/u;
const WEB_NAV_EN = /^(?:please )?(?:open|visit|navigate to|go to|browse to) (?<target>\S+(?: \S+){0,6}?)(?: (?:for me|please))?$/iu;
const WEB_NAV_MAX_LENGTH = 200;

/**
 * External web navigation that the legacy patterns miss ("네이버 로그인 화면 띄워줘", "구글 열어줘", "Open google.com").
 * 판별 근거: 문장 전체가 "대상+이동 동사" 한 동작이고 대상에 외부 웹 단서(외부 서비스명·URL·도메인·웹/브라우저 명사)가 있으며 내부 대상어·절 연결어·등록 워크플로우 ID가 없을 때만 참이고, 모호하면 의도 경계에 맡긴다.
 * The caller must also require that the intent boundary offers no eligible capability, so this guard can only replace
 * a reply that could not have run any capability.
 */
const WEB_NAV_TRAILING = new Set([" ", ".", "!", "?", "。", "…", "~"]);

/** Drop trailing sentence punctuation with one backward scan (a regex anchored at $ re-scans every run of marks). */
function stripTrailingPunctuation(text: string): string {
  let end = text.length;
  while (end > 0 && WEB_NAV_TRAILING.has(text[end - 1]!)) end--;
  return text.slice(0, end);
}

export function requestsExternalWebNavigation(text: string, workflows: readonly string[] = []): boolean {
  // Every step before the length cap is linear; all patterns below run on at most WEB_NAV_MAX_LENGTH characters.
  // NFKC folds full-width letters and dots but can lengthen text ("…" becomes "..."), so the cap is checked again after it.
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed || collapsed.length > WEB_NAV_MAX_LENGTH) return false;
  const folded = collapsed.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (folded.length > WEB_NAV_MAX_LENGTH) return false;
  const request = stripTrailingPunctuation(folded);
  if (!request) return false;
  const target = (WEB_NAV_KO.exec(request) ?? WEB_NAV_EN.exec(request))?.groups?.target;
  if (!target || !WEB_NAV_EXTERNAL_CUE.test(target)) return false;
  // Judge clause joiners and internal words outside URLs/hosts: "?a=1&b=2" or "status.example.net" are part of the address.
  const words = target.replace(WEB_NAV_HOST_ALL, " ");
  if (WEB_NAV_CLAUSE_JOIN.test(words) || WEB_NAV_INTERNAL_TARGET.test(words)) return false;
  const named = resolveWorkflowMatches(request, workflows);
  return named.matched.length === 0 && !named.ambiguous;
}

function cleanUserText(text: string): string {
  return text.normalize("NFC").replace(SLACK_MENTION, "").replace(/\s+/g, " ").trim();
}

function isHistoricalQuestion(text: string): boolean {
  if (HISTORICAL_EN_QUESTION.test(text)) return true;
  if (HISTORICAL_KO_QUESTION.test(text) && !KO_WRITE_IMPERATIVE_ENDING.test(text)) return true;
  return false;
}

function isInformationQuestion(text: string): boolean {
  if (EN_INFO_QUESTION.test(text)) return true;
  return KO_WH_WORD.test(text) && KO_QUESTION_ENDING.test(text) && !KO_REQUEST_ENDING.test(text);
}

/**
 * Strip explicitly rejected topic/entity clauses ("그거 말고 ...", "워크플로우 말고 ...", "never mind that workflow, ...")
 * so rejected keywords or IDs cannot self-trigger capabilities or inherit the discarded prior topic.
 */
function stripRejectedTopicClauses(text: string, workflows: readonly string[]): { text: string; rejectedPrior: boolean } {
  let out = text;
  let rejectedPrior = false;

  const stripAlwaysReject = (re: RegExp) => {
    out = out.replace(re, () => {
      rejectedPrior = true;
      return " ";
    });
  };

  stripAlwaysReject(KO_DEMONSTRATIVE_REJECT);
  stripAlwaysReject(KO_DISMISS_REJECT);
  stripAlwaysReject(KO_DOMAIN_REJECT);
  stripAlwaysReject(KO_ENTITY_REJECT);
  stripAlwaysReject(EN_TOPIC_REJECT);

  out = out.replace(KO_SINGLE_TOKEN_REJECT, (match) => {
    const token = match.trim().split(/\s+/)[0] ?? "";
    if (
      token
      && (
        /\b(?:m|sms|rem)_[A-Za-z0-9_-]+\b/i.test(token)
        || EMAIL_ADDRESS.test(token)
        || MARKDOWN_FILE.test(token)
        || resolveWorkflowMatches(token, workflows).matched.length > 0
      )
    ) {
      rejectedPrior = true;
    }
    return " ";
  });

  return { text: out.replace(/\s+/g, " ").trim(), rejectedPrior };
}

function extractRegexMatches(text: string, re: RegExp, group = 0): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(re)) {
    const val = m[group]?.normalize("NFC").trim().toLowerCase();
    if (val) out.add(val);
  }
  return [...out];
}

function matchesExactEntity(allowed: readonly string[], proposed: unknown): boolean {
  if (typeof proposed !== "string") return false;
  const norm = proposed.normalize("NFC").trim().toLowerCase();
  return allowed.includes(norm);
}

/** Exact case-sensitive workflow ID match preserving SQLite registry identity. */
function matchesExactWorkflow(allowed: readonly string[], proposed: unknown): boolean {
  if (typeof proposed !== "string") return false;
  return allowed.includes(proposed.trim());
}

/**
 * Resolve full KEY_RE tokens in text against registered workflow IDs.
 * Preserves exact casing, supports 1-character and dotted IDs without substring matching,
 * and flags ambiguous case-folded collisions (e.g. "DEPLOY" when both "deploy" and "Deploy" exist).
 */
function resolveWorkflowMatches(text: string, workflows: readonly string[]): { matched: string[]; ambiguous: boolean } {
  if (!workflows.length) return { matched: [], ambiguous: false };
  const exactSet = new Set(workflows);
  const foldedMap = new Map<string, string[]>();
  for (const id of workflows) {
    const key = id.toLowerCase();
    const list = foldedMap.get(key) ?? [];
    list.push(id);
    foldedMap.set(key, list);
  }
  const matched = new Set<string>();
  let ambiguous = false;
  for (const m of text.matchAll(WORKFLOW_TOKEN_ALL)) {
    const raw = m[0];
    if (!raw || raw === "." || raw === "..") continue;
    const candidate = exactSet.has(raw) ? raw : raw.replace(/\.+$/, "");
    if (!candidate) continue;
    if (exactSet.has(candidate)) {
      matched.add(candidate);
      continue;
    }
    const folded = foldedMap.get(candidate.toLowerCase());
    if (folded && folded.length === 1) {
      matched.add(folded[0]!);
    } else if (folded && folded.length > 1) {
      ambiguous = true;
    }
  }
  return { matched: [...matched], ambiguous };
}

/** Extract explicitly designated email recipients, excluding sender/source-only addresses. */
function extractEmailTargets(text: string): { all: string[]; targets: string[]; sources: string[] } {
  const all = extractRegexMatches(text, EMAIL_ADDRESS_ALL);
  if (!all.length) return { all: [], targets: [], sources: [] };
  const designated = new Set([
    ...extractRegexMatches(text, EMAIL_RECIPIENT_KO, 1),
    ...extractRegexMatches(text, EMAIL_RECIPIENT_EN, 1),
  ]);
  const sources = new Set([
    ...extractRegexMatches(text, EMAIL_SOURCE_KO, 1),
    ...extractRegexMatches(text, EMAIL_SOURCE_EN, 1),
  ]);
  if (designated.size > 0) return { all, targets: [...designated], sources: [...sources] };
  const nonSource = all.filter((addr) => !sources.has(addr));
  return { all, targets: nonSource, sources: [...sources] };
}

/** Extract explicitly designated markdown write targets, excluding read-source-only files. */
function extractMarkdownTargets(text: string): { all: string[]; targets: string[]; sources: string[] } {
  const all = extractRegexMatches(text, MARKDOWN_FILE_ALL, 1);
  if (!all.length) return { all: [], targets: [], sources: [] };
  const designated = new Set([
    ...extractRegexMatches(text, MD_TARGET_KO, 1),
    ...extractRegexMatches(text, MD_TARGET_EN, 1),
  ]);
  const sources = new Set([
    ...extractRegexMatches(text, MD_SOURCE_KO, 1),
    ...extractRegexMatches(text, MD_SOURCE_EN, 1),
  ]);
  if (designated.size > 0) return { all, targets: [...designated], sources: [...sources] };
  const nonSource = all.filter((f) => !sources.has(f));
  return { all, targets: nonSource, sources: [...sources] };
}

/** Read only prior user turns from thread history (excluding any trailing copy of the current turn). */
function extractPriorUserTurns(current: string, context: Record<string, unknown>): string[] {
  const raw = context?.history;
  if (!Array.isArray(raw)) return [];
  const turns: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as { role?: unknown; text?: unknown };
    if (entry.role !== "user" || typeof entry.text !== "string") continue;
    const cleaned = cleanUserText(entry.text);
    if (cleaned) turns.push(cleaned);
  }
  if (turns.length && turns[turns.length - 1] === current) turns.pop();
  return turns.slice(-6);
}

function ruleDomainHint(turn: string): Topic | null {
  if (/^(?:상태|미션\s+상태|목록|미션\s+목록)(?:\s+\S+)?$|^취소\s+\S+$|^실행\s+\S+$/.test(turn)) return "mission";
  if (/^워크플로우(?: 목록)?$/.test(turn)) return "workflow";
  if (/^문자(?: 목록)?$|^문자\s+답장\s+\S+\s+[\s\S]+$/.test(turn)) return "sms";
  if (/^브리핑$/.test(turn)) return "briefing";
  if (/^승인(?: 목록)?$/.test(turn)) return "interaction";
  if (/^리마인더(?: 목록|\s+취소\s+\S+|\s+\d+\s*(?:분|시간)[\s\S]+)?$/.test(turn)) return "reminder";
  return null;
}

function hasSmsDomain(text: string): boolean {
  if (SMS_STRONG_DOMAIN.test(text)) return true;
  return SMS_GENERIC_DOMAIN.test(text) && !NON_SMS_MESSAGE_QUALIFIER.test(text);
}

function hasEmailDomain(text: string): boolean {
  return EMAIL_EXPLICIT.test(text) || EMAIL_ADDRESS.test(text);
}

function hasMemoryDomain(text: string): boolean {
  return MEMORY_DOMAIN.test(text) || MARKDOWN_FILE.test(text);
}

function hasOtherReadDomain(text: string): boolean {
  return WORKFLOW_LIST_DOMAIN.test(text)
    || hasSmsDomain(text)
    || INTERACTION_DOMAIN.test(text)
    || REMINDER_LIST_DOMAIN.test(text)
    || BRIEFING_STRONG.test(text);
}

function analyzeTurn(rawTurn: string, workflows: readonly string[]): TurnAnalysis {
  const cleaned = cleanUserText(rawTurn);
  const { text, rejectedPrior } = stripRejectedTopicClauses(cleaned, workflows);
  if (!text) {
    return {
      text: "",
      rejectedPrior,
      topics: new Set(),
      references: [],
      bareFollowup: false,
      foreignSubject: false,
      historical: false,
      allowsWrite: false,
      missionIds: [],
      smsIds: [],
      reminderIds: [],
      workflowIds: [],
      emails: [],
      mdFiles: [],
    };
  }

  const topics = new Set<Topic>();
  const hint = ruleDomainHint(text);
  if (hint) topics.add(hint);

  const missionIds = extractRegexMatches(text, MISSION_ID_ALL);
  const smsIds = extractRegexMatches(text, SMS_ID_ALL);
  const reminderIds = extractRegexMatches(text, REMINDER_ID_ALL);
  const wfRes = resolveWorkflowMatches(text, workflows);
  const hasWorkflowContext =
    hint === "mission"
    || hint === "workflow"
    || WORKFLOW_MISSION_DOMAIN.test(text)
    || RUN_ACTION.test(text)
    || READ_QUERY_CUE.test(text)
    || CANCEL_ACTION.test(text);
  const workflowIds = hasWorkflowContext ? wfRes.matched : [];
  const emailInfo = extractEmailTargets(text);
  const mdInfo = extractMarkdownTargets(text);

  if (MISSION_CORE_DOMAIN.test(text) || MISSION_STATUS_DOMAIN.test(text) || STANDALONE_STATUS_OR_LIST.test(text) || missionIds.length > 0 || workflowIds.length > 0) {
    topics.add("mission");
  }
  if (WORKFLOW_LIST_DOMAIN.test(text) || WORKFLOW_ONLY_DOMAIN.test(text)) topics.add("workflow");
  if (hasSmsDomain(text) || smsIds.length > 0) topics.add("sms");
  if (BRIEFING_STRONG.test(text)) topics.add("briefing");
  if (INTERACTION_DOMAIN.test(text) || INTERACTION_ID.test(text)) topics.add("interaction");
  if (REMINDER_EXPLICIT.test(text) || reminderIds.length > 0) topics.add("reminder");
  if (CALENDAR_DOMAIN.test(text) && !((mdInfo.all.length > 0 || MEMORY_EXPLICIT.test(text)) && !CALENDAR_EXPLICIT.test(text))) {
    topics.add("calendar");
  }
  if (hasEmailDomain(text)) topics.add("email");
  if (hasMemoryDomain(text)) topics.add("memory");

  const { references, foreignSubject } = extractReferences(text);
  const bareFollowup =
    BARE_READ_FOLLOWUP.test(text)
    || BARE_PROGRESS_FOLLOWUP.test(text)
    || ALL_BARE_ACTIONS.some((re) => re.test(text));
  const historical = isHistoricalQuestion(text);
  const allowsWrite = !historical && !isInformationQuestion(text);

  return {
    text,
    rejectedPrior,
    topics,
    references,
    bareFollowup,
    foreignSubject,
    historical,
    allowsWrite,
    missionIds,
    smsIds,
    reminderIds,
    workflowIds,
    emails: emailInfo.targets,
    mdFiles: mdInfo.targets,
  };
}

function isBareListRuleTurn(turn: string): boolean {
  return /^(?:상태|미션\s+상태|목록|미션\s+목록|워크플로우(?: 목록)?|문자(?: 목록)?|브리핑|승인(?: 목록)?|리마인더(?: 목록)?)$/.test(turn);
}

const DEMONSTRATIVE_TARGET_DOMAINS: readonly (readonly [Topic, TargetKind])[] = [
  ["mission", "missionIds"],
  ["workflow", "workflowIds"],
  ["sms", "smsIds"],
  ["reminder", "reminderIds"],
  ["email", "emails"],
  ["memory", "mdFiles"],
];

type TargetResolution =
  | { kind: "explicit"; targets: string[] }
  | { kind: "bound"; targets: string[] }
  | { kind: "unresolved" }
  | { kind: "unbound" };

/**
 * Shared fail-closed target resolver for singular/plural referential and explicit entity bindings.
 * - Explicit current targets always form the complete allowed set (never unioned with prior turns).
 * - Demonstrative mentions ("그 미션", "that mission", "그 파일") require resolvable bound targets
 *   in the active thread state; missing or ambiguous singular targets fail closed.
 */
function resolveTargetBinding(
  domain: Topic,
  currentTargets: string[],
  priorTargets: string[],
  analysis: TurnAnalysis,
  isActiveTopic: boolean,
  options?: { ambiguousCurrent?: boolean; currentExplicitMentions?: number; alsoDomain?: Topic },
): TargetResolution {
  if (options?.ambiguousCurrent && currentTargets.length === 0) return { kind: "unresolved" };
  if (currentTargets.length > 0) return { kind: "explicit", targets: currentTargets };

  const domainRefs = analysis.references.filter((r) => r.domain === domain);
  const hasDemonstrative = domainRefs.some((r) => r.kind === "demonstrative");
  const hasExplicitOtherDomainTarget =
    (domain !== "mission" && analysis.missionIds.length > 0)
    || (domain !== "sms" && analysis.smsIds.length > 0)
    || (domain !== "reminder" && analysis.reminderIds.length > 0)
    || (domain !== "workflow" && analysis.workflowIds.length > 0)
    || (domain !== "email" && analysis.emails.length > 0)
    || (domain !== "memory" && analysis.mdFiles.length > 0);
  const activePossessives = analysis.references.filter(
    (r) => r.possessive && (r.domain === domain || (r.domain === null && isActiveTopic && !hasExplicitOtherDomainTarget)),
  );
  const hasPlural = domainRefs.length > 0
    ? domainRefs.every((r) => r.plural)
    : analysis.references.some((r) =>
        r.plural && (r.domain === null || (options?.alsoDomain !== undefined && r.domain === options.alsoDomain)));
  const needsSingularDemonstrative = domainRefs.some((r) => r.kind === "demonstrative" && !r.plural);
  const needsSingularPossessive = activePossessives.some((r) => !r.plural);

  if (options?.currentExplicitMentions && options.currentExplicitMentions > 0) {
    if (isActiveTopic && (analysis.references.length > 0 || analysis.bareFollowup)) {
      if (priorTargets.length === 0) return { kind: "unresolved" };
      if (priorTargets.length > 1 && !hasPlural) return { kind: "unresolved" };
      return { kind: "bound", targets: priorTargets };
    }
    return { kind: "unresolved" };
  }

  if (hasDemonstrative) {
    if (priorTargets.length === 0) return { kind: "unresolved" };
    if (needsSingularDemonstrative && priorTargets.length > 1) return { kind: "unresolved" };
    return { kind: "bound", targets: priorTargets };
  }

  if (activePossessives.length > 0) {
    if (!isActiveTopic || priorTargets.length === 0) return { kind: "unresolved" };
    if (needsSingularPossessive && priorTargets.length > 1) return { kind: "unresolved" };
    return { kind: "bound", targets: priorTargets };
  }

  const isTopicFollowup =
    analysis.bareFollowup
    || ADDITIVE_FOLLOWUP.test(analysis.text)
    || analysis.references.some((r) => r.domain === null || r.domain === domain || (options?.alsoDomain !== undefined && r.domain === options.alsoDomain));

  if (isActiveTopic && priorTargets.length > 0 && isTopicFollowup) {
    const usesOrdinal = analysis.references.some((r) => r.kind === "ordinal");
    if (priorTargets.length > 1 && !hasPlural && !usesOrdinal) return { kind: "unresolved" };
    return { kind: "bound", targets: priorTargets };
  }

  return { kind: "unbound" };
}

function allowsResolvedTarget(resolution: TargetResolution, proposed: unknown, exactCase = false): boolean {
  if (resolution.kind === "unresolved") return false;
  if (resolution.kind === "unbound") return true;
  if (proposed === undefined) return true;
  return exactCase
    ? matchesExactWorkflow(resolution.targets, proposed)
    : matchesExactEntity(resolution.targets, proposed);
}

function hasDemonstrativeFor(analysis: TurnAnalysis, domain: Topic): boolean {
  return analysis.references.some((r) => r.kind === "demonstrative" && r.domain === domain);
}

function hasUnresolvedTurnDemonstrative(analysis: TurnAnalysis, state: ThreadState): boolean {
  for (const [domain, key] of DEMONSTRATIVE_TARGET_DOMAINS) {
    if (analysis[key].length > 0) continue;
    const resolution = resolveTargetBinding(domain, [], state[key], analysis, state.topics.has(domain));
    if (resolution.kind === "unresolved") return true;
  }
  return false;
}

/**
 * Advance thread state across prior user turns chronologically:
 * - Consecutive referential follow-ups on the same topic retain the initially explicit target IDs.
 * - Explicit new targets replace (never union) prior targets; list queries clear prior targets.
 * - Topic rejections ("그거 말고 ..."), unrelated/foreign turns, unresolved demonstratives,
 *   or topic switches clear prior target inheritance.
 */
function advanceThreadState(priorTurns: readonly string[], workflows: readonly string[]): ThreadState {
  let state: ThreadState = EMPTY_STATE;
  for (const turn of priorTurns) {
    const a = analyzeTurn(turn, workflows);
    if (a.rejectedPrior) state = EMPTY_STATE;
    if (!a.text) {
      state = EMPTY_STATE;
      continue;
    }
    if (hasUnresolvedTurnDemonstrative(a, state)) {
      state = EMPTY_STATE;
      continue;
    }
    if (a.topics.size === 0) {
      const additiveWrite =
        ADDITIVE_FOLLOWUP.test(a.text)
        && ((state.topics.has("memory") && MEMORY_WRITE_ACTION.test(a.text))
          || (state.topics.has("calendar") && CALENDAR_CREATE_ACTION.test(a.text))
          || (state.topics.has("reminder") && REMINDER_ADD_VERB.test(a.text)));
      const isGenericFollowup =
        !a.rejectedPrior
        && ((!a.foreignSubject && (a.bareFollowup || a.references.length > 0)) || additiveWrite);
      if (!isGenericFollowup) state = EMPTY_STATE;
      continue;
    }
    const hasRef = !a.rejectedPrior && (a.references.length > 0 || a.bareFollowup);
    const continuesTopic = hasRef && [...a.topics].some((t) => state.topics.has(t));
    const missionEval = evaluateMissionClauses(a.text, state.missionIds);
    if (!continuesTopic) {
      state = {
        topics: a.topics,
        missionIds: missionEval.clearsTrailingMissionScope ? [] : a.missionIds,
        smsIds: hasListIntentFor(a.text, "sms") ? [] : a.smsIds,
        reminderIds: hasListIntentFor(a.text, "reminder") ? [] : a.reminderIds,
        workflowIds: hasListIntentFor(a.text, "workflow") ? [] : a.workflowIds,
        emails: a.emails,
        mdFiles: a.mdFiles,
      };
      continue;
    }
    const clearsAllTargets = isBareListRuleTurn(a.text);
    const pick = (
      domain: Topic,
      next: string[],
      prev: string[],
      listDomain?: "mission" | "workflow" | "sms" | "reminder",
      alsoDomain?: Topic,
    ) => {
      if (clearsAllTargets) return [];
      if (listDomain === "mission" && missionEval.clearsTrailingMissionScope) return [];
      if (listDomain !== undefined && listDomain !== "mission" && hasListIntentFor(a.text, listDomain)) return [];
      if (next.length > 0) return next;
      return state.topics.has(domain) && (a.topics.has(domain) || (alsoDomain !== undefined && a.topics.has(alsoDomain)))
        ? prev
        : [];
    };
    state = {
      topics: a.topics,
      missionIds: pick("mission", a.missionIds, state.missionIds, "mission"),
      smsIds: pick("sms", a.smsIds, state.smsIds, "sms"),
      reminderIds: pick("reminder", a.reminderIds, state.reminderIds, "reminder"),
      workflowIds: pick("workflow", a.workflowIds, state.workflowIds, "workflow", "mission"),
      emails: pick("email", a.emails, state.emails),
      mdFiles: pick("memory", a.mdFiles, state.mdFiles),
    };
  }
  return state;
}

export function registeredWorkflowIds(ctx: CapabilityContext): readonly string[] {
  const rows = ctx.runner.db
    .prepare("SELECT DISTINCT id FROM workflow_defs WHERE id <> 'adhoc'")
    .all() as { id: string }[];
  return rows.map((r) => r.id).filter((id) => id.length >= 1);
}

function canFallbackToTopic(analysis: TurnAnalysis, topic: Topic, alsoTopic?: Topic): boolean {
  if (analysis.foreignSubject) {
    const additiveWrite =
      ADDITIVE_FOLLOWUP.test(analysis.text)
      && ((topic === "memory" && MEMORY_WRITE_ACTION.test(analysis.text))
        || (topic === "calendar" && CALENDAR_CREATE_ACTION.test(analysis.text))
        || (topic === "reminder" && REMINDER_ADD_VERB.test(analysis.text)));
    if (!additiveWrite) return false;
  }
  if (analysis.bareFollowup) return true;
  return analysis.references.some((r) =>
    r.domain === null || r.domain === topic || (alsoTopic !== undefined && r.domain === alsoTopic));
}

function supportsCapability(
  name: CapabilityName,
  analysis: TurnAnalysis,
  activePrior: ThreadState,
  hasAttachments: boolean,
  workflows: readonly string[],
  allowPriorTopicFallback: boolean,
  callInput?: Record<string, unknown>,
): boolean {
  const current = analysis.text;
  const hasAdditive = ADDITIVE_FOLLOWUP.test(current);
  const hasReadQuery = READ_QUERY_CUE.test(current);
  const isReadFollowupFor = (topic: Topic): boolean =>
    BARE_READ_FOLLOWUP.test(current)
    || (canFallbackToTopic(analysis, topic) && analysis.references.length > 0 && hasReadQuery);

  const currentMissionIds = analysis.missionIds;
  const currentSmsIds = analysis.smsIds;
  const currentReminderIds = analysis.reminderIds;
  const wfRes = resolveWorkflowMatches(current, workflows);
  const currentEmailInfo = extractEmailTargets(current);
  const currentMdInfo = extractMarkdownTargets(current);

  const missionTarget = resolveTargetBinding("mission", currentMissionIds, activePrior.missionIds, analysis, activePrior.topics.has("mission"));
  const workflowTarget = resolveTargetBinding("workflow", wfRes.matched, activePrior.workflowIds, analysis, activePrior.topics.has("workflow") || activePrior.topics.has("mission"), {
    ambiguousCurrent: wfRes.ambiguous,
    alsoDomain: "mission",
  });
  const smsTarget = resolveTargetBinding("sms", currentSmsIds, activePrior.smsIds, analysis, activePrior.topics.has("sms"));
  const reminderTarget = resolveTargetBinding("reminder", currentReminderIds, activePrior.reminderIds, analysis, activePrior.topics.has("reminder"));
  const emailTarget = resolveTargetBinding("email", currentEmailInfo.targets, activePrior.emails, analysis, activePrior.topics.has("email"), {
    currentExplicitMentions: currentEmailInfo.all.length,
  });
  const memoryTarget = resolveTargetBinding("memory", currentMdInfo.targets, activePrior.mdFiles, analysis, activePrior.topics.has("memory"), {
    currentExplicitMentions: currentMdInfo.all.length,
  });

  switch (name) {
    case "missions.list": {
      const hasMissionDemo = hasDemonstrativeFor(analysis, "mission");
      const hasPossessiveRef = analysis.references.some((r) => r.possessive);
      const missionEval = evaluateMissionClauses(current, activePrior.missionIds);
      const scopedMissionTurn =
        currentMissionIds.length > 0
        || hasMissionDemo
        || hasPossessiveRef
        || missionTarget.kind === "unresolved"
        || isScopedMissionContainer(current)
        || missionEval.hasScopedMissionTurn
        || (activePrior.missionIds.length > 0 && (analysis.references.length > 0 || analysis.bareFollowup));
      if (scopedMissionTurn) return missionEval.hasIndependentGlobalList;
      if (missionEval.hasIndependentGlobalList || STANDALONE_STATUS_OR_LIST.test(current)) return true;
      if (wfRes.matched.length > 0 && (analysis.historical || /\b(?:start\s+time|end\s+time|run\s+history|logs?|status|duration)\b|시작\s*(?:시각|시간)|실행\s*(?:이력|기록)/i.test(current))) {
        return true;
      }
      if (
        activePrior.missionIds.length === 0
        && !hasOtherReadDomain(current)
        && (
          UNSCOPED_TASK_RUN_LIST.test(current)
          || UNSCOPED_TASK_RUNNING_OR_QUEUED.test(current)
          || (MISSION_STATUS_QUALIFIED_JOB_KO.test(current) && hasReadQuery)
        )
      ) {
        return true;
      }
      return allowPriorTopicFallback && activePrior.topics.has("mission") && activePrior.missionIds.length === 0 && isReadFollowupFor("mission");
    }

    case "missions.status": {
      if (currentMissionIds.length > 0) {
        return allowsResolvedTarget(missionTarget, callInput?.id);
      }
      const directStatus = MISSION_STATUS_DOMAIN.test(current)
        && (MISSION_STATUS_QUERY.test(current) || (hasDemonstrativeFor(analysis, "mission") && hasReadQuery));
      if (directStatus) {
        return allowsResolvedTarget(missionTarget, callInput?.id);
      }
      if (allowPriorTopicFallback && activePrior.topics.has("mission") && (BARE_PROGRESS_FOLLOWUP.test(current) || isReadFollowupFor("mission"))) {
        return allowsResolvedTarget(missionTarget, callInput?.id);
      }
      return false;
    }

    case "missions.run": {
      if (!analysis.allowsWrite || !RUN_ACTION.test(current)) return false;
      if (WORKFLOW_AVAILABILITY_QUESTION.test(current) && !IMPERATIVE_RUN_ACTION.test(current)) return false;
      if (hasDemonstrativeFor(analysis, "mission") && missionTarget.kind === "unresolved") return false;
      if (wfRes.ambiguous && wfRes.matched.length === 0) return false;
      if (wfRes.matched.length > 0) {
        return allowsResolvedTarget(workflowTarget, callInput?.workflow, true);
      }
      if (WORKFLOW_MISSION_DOMAIN.test(current)) {
        return allowsResolvedTarget(workflowTarget, callInput?.workflow, true);
      }
      if (allowPriorTopicFallback && (activePrior.topics.has("workflow") || activePrior.topics.has("mission")) && (canFallbackToTopic(analysis, "workflow", "mission") || BARE_RUN.test(current))) {
        return allowsResolvedTarget(workflowTarget, callInput?.workflow, true);
      }
      return false;
    }

    case "missions.cancel": {
      if (!analysis.allowsWrite || !CANCEL_ACTION.test(current)) return false;
      if (currentMissionIds.length > 0) {
        return allowsResolvedTarget(missionTarget, callInput?.id);
      }
      const directTarget = MISSION_CORE_DOMAIN.test(current)
        || WORKFLOW_MISSION_DOMAIN.test(current)
        || /돌린|실행\s*한|돌아가는/.test(current);
      if (directTarget) {
        return allowsResolvedTarget(missionTarget, callInput?.id);
      }
      if (REMINDER_EXPLICIT.test(current)) return false;
      if (allowPriorTopicFallback && activePrior.topics.has("mission") && (canFallbackToTopic(analysis, "mission") || BARE_CANCEL.test(current))) {
        return allowsResolvedTarget(missionTarget, callInput?.id);
      }
      return false;
    }

    case "workflows.list": {
      if (hasDemonstrativeFor(analysis, "workflow") && workflowTarget.kind === "unresolved" && !hasListIntentFor(current, "workflow")) {
        return false;
      }
      if (WORKFLOW_LIST_DOMAIN.test(current)) return true;
      return allowPriorTopicFallback && activePrior.topics.has("workflow") && isReadFollowupFor("workflow");
    }

    case "sms.list": {
      const smsListIntent = hasListIntentFor(current, "sms");
      if (currentSmsIds.length > 0 && SMS_REPLY_ACTION.test(current) && !smsListIntent) return false;
      if (hasDemonstrativeFor(analysis, "sms") && smsTarget.kind === "unresolved" && !smsListIntent) return false;
      if (analysis.references.length > 0 && activePrior.smsIds.length > 0 && SMS_REPLY_ACTION.test(current) && !smsListIntent) return false;
      if (hasSmsDomain(current) || currentSmsIds.length > 0) return true;
      return allowPriorTopicFallback && activePrior.topics.has("sms") && isReadFollowupFor("sms");
    }

    case "sms.reply": {
      if (!analysis.allowsWrite || !SMS_REPLY_ACTION.test(current)) return false;
      // Exact ID match only: normalizeSmsId keeps sms_1 and sms_000001 distinct, and execution uses the card ID.
      if (currentSmsIds.length > 0) {
        return allowsResolvedTarget(smsTarget, callInput?.id);
      }
      if (hasSmsDomain(current)) {
        return allowsResolvedTarget(smsTarget, callInput?.id);
      }
      if (hasEmailDomain(current)) return false;
      if (allowPriorTopicFallback && activePrior.topics.has("sms") && (canFallbackToTopic(analysis, "sms") || REPLY_INHERENT.test(current) || BARE_SEND.test(current))) {
        return allowsResolvedTarget(smsTarget, callInput?.id);
      }
      return false;
    }

    case "briefing.get": {
      if (BRIEFING_STRONG.test(current)) return true;
      if (SUMMARY_CUE.test(current) && !hasAttachments && !DOC_MEDIA_REF.test(current) && (OPS_TIME_CUE.test(current) || (allowPriorTopicFallback && activePrior.topics.has("briefing")))) {
        return true;
      }
      return allowPriorTopicFallback && activePrior.topics.has("briefing") && isReadFollowupFor("briefing");
    }

    case "interactions.list": {
      if (INTERACTION_DOMAIN.test(current) || INTERACTION_ID.test(current)) return true;
      return allowPriorTopicFallback && activePrior.topics.has("interaction") && isReadFollowupFor("interaction");
    }

    case "reminders.list": {
      const reminderListIntent = hasListIntentFor(current, "reminder");
      if (currentReminderIds.length > 0 && REMINDER_CANCEL_ACTION.test(current) && !reminderListIntent) return false;
      if (hasDemonstrativeFor(analysis, "reminder") && reminderTarget.kind === "unresolved" && !reminderListIntent) return false;
      if (analysis.references.length > 0 && activePrior.reminderIds.length > 0 && REMINDER_CANCEL_ACTION.test(current) && !reminderListIntent) return false;
      if (REMINDER_LIST_DOMAIN.test(current) || currentReminderIds.length > 0) return true;
      return allowPriorTopicFallback && activePrior.topics.has("reminder") && isReadFollowupFor("reminder");
    }

    case "reminders.add": {
      if (!analysis.allowsWrite) return false;
      if (REMINDER_ENGLISH_PHRASE.test(current)) return true;
      if (REMINDER_EXPLICIT.test(current) && REMINDER_ADD_VERB.test(current)) return true;
      if (REMINDER_EXPLICIT.test(current) && !REMINDER_CANCEL_ACTION.test(current) && !hasReadQuery && REMINDER_REQUEST_PHRASE.test(current)) {
        return true;
      }
      if (REMINDER_TIME_LOCATIVE.test(current) && REMINDER_NOTIFY_VERB.test(current)) return true;
      return allowPriorTopicFallback && activePrior.topics.has("reminder") && REMINDER_ADD_VERB.test(current) && (canFallbackToTopic(analysis, "reminder") || hasAdditive || REMINDER_TIME_LOCATIVE.test(current) || BARE_REMINDER_ADD.test(current));
    }

    case "reminders.cancel": {
      if (!analysis.allowsWrite || !REMINDER_CANCEL_ACTION.test(current)) return false;
      if (currentReminderIds.length > 0) {
        return allowsResolvedTarget(reminderTarget, callInput?.id);
      }
      if (REMINDER_EXPLICIT.test(current)) {
        return allowsResolvedTarget(reminderTarget, callInput?.id);
      }
      if (WORKFLOW_MISSION_DOMAIN.test(current) || currentMissionIds.length > 0) return false;
      if (allowPriorTopicFallback && activePrior.topics.has("reminder") && (canFallbackToTopic(analysis, "reminder") || BARE_REMINDER_CANCEL.test(current))) {
        return allowsResolvedTarget(reminderTarget, callInput?.id);
      }
      return false;
    }

    case "calendar.create": {
      if (!analysis.allowsWrite || !CALENDAR_CREATE_ACTION.test(current)) return false;
      if (CALENDAR_DOMAIN.test(current)) {
        if ((currentMdInfo.all.length > 0 || MEMORY_EXPLICIT.test(current)) && !CALENDAR_EXPLICIT.test(current)) return false;
        return true;
      }
      return allowPriorTopicFallback && activePrior.topics.has("calendar") && (canFallbackToTopic(analysis, "calendar") || hasAdditive || BARE_CALENDAR_CREATE.test(current));
    }

    case "gmail.send": {
      if (!analysis.allowsWrite || !EMAIL_SEND_ACTION.test(current)) return false;
      if (currentEmailInfo.targets.length > 0) {
        return allowsResolvedTarget(emailTarget, callInput?.to);
      }
      // If emails were mentioned only as source/sender with no designated recipient, never allow sending to them.
      if (currentEmailInfo.all.length > 0) {
        if (callInput && matchesExactEntity(currentEmailInfo.sources, callInput.to)) return false;
        return allowPriorTopicFallback && allowsResolvedTarget(emailTarget, callInput?.to);
      }
      if (EMAIL_EXPLICIT.test(current)) {
        return allowsResolvedTarget(emailTarget, callInput?.to);
      }
      if (hasSmsDomain(current) || currentSmsIds.length > 0) return false;
      if (allowPriorTopicFallback && activePrior.topics.has("email") && (canFallbackToTopic(analysis, "email") || BARE_SEND.test(current))) {
        return allowsResolvedTarget(emailTarget, callInput?.to);
      }
      return false;
    }

    case "memory.propose": {
      if (!analysis.allowsWrite) return false;
      const hasRememberWrite = MEMORY_REMEMBER_WRITE.test(current) && !current.endsWith("?");
      if (!MEMORY_WRITE_ACTION.test(current) && !hasRememberWrite) return false;
      if (currentMdInfo.targets.length > 0) {
        return allowsResolvedTarget(memoryTarget, callInput?.file);
      }
      if (currentMdInfo.all.length > 0) {
        if (callInput && matchesExactEntity(currentMdInfo.sources, callInput.file)) return false;
        if (MEMORY_DOMAIN.test(current)) {
          return allowsResolvedTarget(memoryTarget, callInput?.file);
        }
        return allowPriorTopicFallback && allowsResolvedTarget(memoryTarget, callInput?.file);
      }
      if (MEMORY_DOMAIN.test(current)) {
        return allowsResolvedTarget(memoryTarget, callInput?.file);
      }
      if (allowPriorTopicFallback && activePrior.topics.has("memory") && (canFallbackToTopic(analysis, "memory") || hasAdditive || BARE_MEMORY_WRITE.test(current))) {
        return allowsResolvedTarget(memoryTarget, callInput?.file);
      }
      return false;
    }
  }
}

function evaluateIntent(input: IntentInput, registeredWorkflows: readonly string[]) {
  const rawCurrent = cleanUserText(input.text);
  if (!rawCurrent) return null;
  const analysis = analyzeTurn(rawCurrent, registeredWorkflows);
  if (!analysis.text) return null;
  const priorTurns = analysis.rejectedPrior ? [] : extractPriorUserTurns(rawCurrent, input.context);
  const activePrior = analysis.rejectedPrior ? EMPTY_STATE : advanceThreadState(priorTurns, registeredWorkflows);
  const hasAttachments = Boolean(input.attachments);
  // Current explicit capability domains take precedence; reserve prior-topic fallback for unresolved references.
  const hasDirectMatch = CAPABILITIES.some((cap) =>
    supportsCapability(cap.name, analysis, activePrior, hasAttachments, registeredWorkflows, false));
  return { analysis, activePrior, hasAttachments, allowPriorTopicFallback: !analysis.rejectedPrior && !hasDirectMatch };
}

/** Return the subset of capabilities whose intent aligns with the user request and thread history. */
export function eligibleCapabilities(
  input: IntentInput,
  registeredWorkflows: readonly string[] = [],
): readonly CapabilityDefinition[] {
  const state = evaluateIntent(input, registeredWorkflows);
  if (!state) return [];
  return CAPABILITIES.filter((cap) =>
    supportsCapability(cap.name, state.analysis, state.activePrior, state.hasAttachments, registeredWorkflows, state.allowPriorTopicFallback));
}

/** Check whether a model-proposed capability call matches the user's actual request intent. */
export function isCapabilityCallAllowed(
  call: ProposedCall,
  input: IntentInput,
  registeredWorkflows: readonly string[] = [],
): boolean {
  const state = evaluateIntent(input, registeredWorkflows);
  if (!state) return false;
  return supportsCapability(call.name, state.analysis, state.activePrior, state.hasAttachments, registeredWorkflows, state.allowPriorTopicFallback, call.input);
}
