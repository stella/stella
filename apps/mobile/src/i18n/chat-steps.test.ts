import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { AI_ERROR_KINDS } from "@stll/api-contract/ai-errors";
import {
  CODE_TOOL_RESEARCHES,
  type CodeToolResearch,
} from "@stll/api-contract/chat-code-step";
import {
  CHAT_TOOL_LABELS,
  PROCESS_SUMMARY_PHRASES,
  type ProcessSummaryPhrase,
} from "@stll/api-contract/chat-tool-activity";
import { UI_LOCALES } from "@stll/locales";

import { CHAT_FAILURE_KEYS } from "@/state/chat-failure";

import { CATALOGS } from "./catalogs";
import type { MobileMessages } from "./catalogs";
import {
  at,
  nodeSchema,
  REPO_ROOT,
  webCatalog,
} from "./test-support/web-catalog";

/** Titles the web keeps outside `chat.tool` (`getChatToolTitleKey`). */
const WEB_TITLE_KEYS: Readonly<Record<string, readonly string[]>> = {
  search_library: ["knowledge", "library", "searchPlaceholder"],
  list_connectable_connectors: ["catalogue", "filter", "mcps"],
  show_visual: ["chat", "generatedView"],
  "skill-edit": ["common", "edit"],
};

/** Where the web keeps the title of each research a code step does
 *  (`CODE_TOOL_RESEARCH_TITLE_KEYS` in `tool-call-title.logic.ts`). */
const WEB_RESEARCH_TITLE_KEYS = {
  caseLaw: ["chat", "toolCall", "searchingCaseLaw"],
  legislation: ["chat", "toolCall", "readingLegislation"],
  legislationAndCaseLaw: ["chat", "toolCall", "searchingLegislationAndCaseLaw"],
} as const satisfies Record<CodeToolResearch, readonly string[]>;

/**
 * Where the phone (`answer-steps`) and the web (`chat-step-summary`) keep
 * each phrase of a run's summary: under `processSummary`, except the two
 * counts both share with other rows.
 */
const SHARED_SUMMARY_KEYS: Partial<
  Record<ProcessSummaryPhrase, { phone: string[]; web: string[] }>
> = {
  lookups: { phone: ["lookupCount"], web: ["chat", "toolCall", "lookupCount"] },
  steps: { phone: ["stepCount"], web: ["common", "stepCount"] },
};
const phoneSummaryKey = (phrase: ProcessSummaryPhrase) =>
  SHARED_SUMMARY_KEYS[phrase]?.phone ?? ["processSummary", phrase];
const webSummaryKey = (phrase: ProcessSummaryPhrase) =>
  SHARED_SUMMARY_KEYS[phrase]?.web ?? ["chat", "processSummary", phrase];

/**
 * Where the web keeps each phrase of a coding agent's own steps: the title
 * of each kind, the sentences that place a value, a subagent's status, and
 * what a step's stored content says as it opens.
 */
const WEB_LOCAL_RUN_KEYS = {
  title: {
    sign_in: ["chat", "toolCall", "signInToContinue"],
    read: ["chat", "toolCall", "readFile"],
    search: ["chat", "toolCall", "searchFiles"],
    fetch: ["chat", "tool", "fetch_url"],
    plan: ["chat", "toolCall", "updatePlan"],
    proposed_plan: ["chat", "toolCall", "proposedPlan"],
    subagent: ["chat", "toolCall", "subagent"],
    image: ["chat", "toolCall", "viewImage"],
  },
  patternInPath: ["chat", "toolCall", "patternInPath"],
  commandExited: ["chat", "toolCall", "commandExited"],
  fileMoved: ["chat", "toolCall", "fileMoved"],
  browserClick: ["chat", "toolCall", "browserClick"],
  browserType: ["chat", "toolCall", "browserType"],
  browserPressKey: ["chat", "toolCall", "browserPressKey"],
  browserSelect: ["chat", "toolCall", "browserSelect"],
  status: {
    needs_approval: ["chat", "turnStatus", "waitingForApproval"],
    running: ["tasks", "statusValues", "in_progress"],
    failed: ["common", "failed"],
    interrupted: ["chat", "stopped"],
  },
  output: {
    command: ["chat", "toolCall", "output"],
    diff: ["chat", "toolCall", "localOutput", "diff"],
    conversation: ["chat", "toolCall", "localOutput", "conversation"],
    conversationPrompt: [
      "chat",
      "toolCall",
      "localOutput",
      "conversationPrompt",
    ],
    conversationReport: [
      "chat",
      "toolCall",
      "localOutput",
      "conversationReport",
    ],
    cut: ["chat", "toolCall", "localOutput", "cut"],
    empty: ["chat", "toolCall", "localOutput", "empty"],
    arriving: ["chat", "toolCall", "localOutput", "arriving"],
    notCopied: ["chat", "toolCall", "localOutput", "notCopied"],
    notStored: ["chat", "toolCall", "localOutput", "notStored"],
    runBudgetReached: ["chat", "toolCall", "localOutput", "runBudgetReached"],
    imageTooLargeToStore: [
      "chat",
      "toolCall",
      "localOutput",
      "imageTooLargeToStore",
    ],
    loadFailed: ["common", "loadFailed"],
    showMore: ["common", "showMore"],
  },
  sessionNotResumed: ["chat", "localRun", "sessionNotResumed"],
  notices: {
    agentNotice: ["chat", "localRun", "notices", "agentNotice"],
    approvalChanged: ["chat", "localRun", "notices", "approvalChanged"],
    approvalNotShown: ["chat", "localRun", "notices", "approvalNotShown"],
    browserUnavailable: ["chat", "localRun", "notices", "browserUnavailable"],
    configWarning: ["chat", "localRun", "notices", "configWarning"],
    recovered: ["chat", "localRun", "notices", "recovered"],
    retrying: ["chat", "localRun", "notices", "retrying"],
    retryingAttempt: ["chat", "localRun", "notices", "retryingAttempt"],
    signInEnding: ["chat", "localRun", "notices", "signInEnding"],
    silent: ["chat", "localRun", "notices", "silent"],
    skillsUnavailable: ["chat", "localRun", "notices", "skillsUnavailable"],
  },
  steered: ["chat", "tool", "user_message"],
  ranOnModel: ["chat", "ranOnModel"],
  request: {
    cancelled: ["chat", "localRun", "request", "cancelled"],
    runFailed: ["chat", "localRun", "request", "runFailed"],
    runFinished: ["chat", "localRun", "request", "runFinished"],
    runLost: ["chat", "localRun", "request", "runLost"],
    withdrawn: ["chat", "localRun", "request", "withdrawn"],
  },
  desktopSettingsSteps: ["chat", "localRun", "desktopSettingsSteps"],
  errorLimitResetsAt: ["chat", "localRun", "errorLimitResetsAt"],
  approvalAgentRemembers: ["chat", "localRun", "approvalAgentRemembers"],
  approvalAlsoAllows: ["chat", "localRun", "approvalAlsoAllows"],
  approvalAlsoAllowsInConversation: [
    "chat",
    "localRun",
    "approvalAlsoAllowsInConversation",
  ],
  approvalChangeAdd: ["chat", "localRun", "approvalChangeAdd"],
  approvalChangeDelete: ["common", "deleteFile"],
  approvalChangeMove: ["chat", "localRun", "approvalChangeMove"],
  approvalChangeUpdate: ["chat", "localRun", "approvalChangeUpdate"],
  approvalCommand: ["chat", "localRun", "approvalCommand"],
  approvalCommandShortened: ["chat", "localRun", "approvalCommandShortened"],
  approvalCommandShow: ["chat", "localRun", "approvalCommandShow"],
  approvalContentShow: ["chat", "localRun", "approvalContentShow"],
  approvalLinesNotShown: ["chat", "localRun", "approvalLinesNotShown"],
  approvalGrantFolder: ["chat", "localRun", "approvalGrantFolder"],
  approvalGrantRule: ["chat", "localRun", "approvalGrantRule"],
  approvalGrantTool: ["chat", "localRun", "approvalGrantTool"],
  approvalScopeUnknown: ["chat", "localRun", "approvalScopeUnknown"],
  approvalMorePaths: ["chat", "localRun", "approvalMorePaths"],
  approvalPaths: ["chat", "localRun", "approvalPaths"],
  limitReminderNotify: ["chat", "localRun", "limitReminderNotify"],
  limitReminderScheduled: ["chat", "localRun", "limitReminderScheduled"],
  limitResumeContinue: ["chat", "localRun", "limitResumeContinue"],
  limitResumeScheduled: ["chat", "localRun", "limitResumeScheduled"],
  limitReminderCancel: ["common", "cancel"],
  stateLimitUntil: ["chat", "localRun", "stateLimitUntil"],
  stateNeedsLogin: ["chat", "localRun", "stateNeedsLogin"],
  stateNotInstalled: ["chat", "localRun", "stateNotInstalled"],
  stateOffline: ["chat", "localRun", "stateOffline"],
  stateOrganizationOff: ["chat", "localRun", "stateOrganizationOff"],
  stateUnavailable: ["chat", "localRun", "stateUnavailable"],
  stateUnsupported: ["chat", "localRun", "stateUnsupported"],
} as const satisfies WebKeysOf<MobileMessages["chat"]["localRun"]>;

/** Where the web keeps what names the place a chat runs in. */
const WEB_RUN_ON_KEYS = {
  chipLabel: ["chat", "runOn", "chipLabel"],
  checkFailed: ["chat", "runOn", "checkFailed"],
  cloud: ["chat", "runOn", "cloud"],
  localPlace: ["chat", "runOn", "localPlace"],
  startedInCloud: ["chat", "runOn", "startedInCloud"],
  startedInCloudCheckFailed: ["chat", "runOn", "startedInCloudCheckFailed"],
} as const satisfies WebKeysOf<MobileMessages["chat"]["runOn"]>;

/** Where the web keeps the reason each failed turn gives (`AI_FAILURE_ERROR_KEYS`). */
const WEB_FAILURE_KEYS = {
  aiDeadlineExceeded: ["errors", "apiCodes", "aiDeadlineExceeded"],
  aiOutputInvalid: ["errors", "apiCodes", "aiOutputInvalid"],
  aiOutputModerated: ["errors", "apiCodes", "aiOutputModerated"],
  aiPromptBlocked: ["errors", "apiCodes", "aiPromptBlocked"],
  aiUnknown: ["errors", "apiCodes", "aiUnknown"],
  errorActionsUnchecked: ["chat", "localRun", "errorActionsUnchecked"],
  errorFailed: ["chat", "localRun", "errorFailed"],
  errorFolderUnavailable: ["chat", "localRun", "errorFolderUnavailable"],
  errorLimitReached: ["chat", "localRun", "errorLimitReached"],
  errorLost: ["chat", "localRun", "errorLost"],
  errorNeedsLogin: ["chat", "localRun", "errorNeedsLogin"],
  errorNetworkPolicyUnavailable: [
    "chat",
    "localRun",
    "errorNetworkPolicyUnavailable",
  ],
  errorNotReached: ["chat", "localRun", "errorNotReached"],
  errorPermissionsChanged: ["chat", "localRun", "errorPermissionsChanged"],
  errorPermissionsChangedBy: ["chat", "localRun", "errorPermissionsChangedBy"],
  errorPermissionsNotKept: ["chat", "localRun", "errorPermissionsNotKept"],
  errorPermissionsNotKeptBy: ["chat", "localRun", "errorPermissionsNotKeptBy"],
  errorRelinked: ["chat", "localRun", "errorRelinked"],
  errorRestoring: ["chat", "localRun", "errorRestoring"],
  errorToolsUnavailable: ["chat", "localRun", "errorToolsUnavailable"],
  errorTurnedOff: ["chat", "localRun", "errorTurnedOff"],
  errorUnavailable: ["chat", "localRun", "errorUnavailable"],
  errorUnlinked: ["chat", "localRun", "errorUnlinked"],
  errorAccessEnded: ["chat", "localRun", "errorAccessEnded"],
  refusalFolderNotApproved: ["chat", "localRun", "refusalFolderNotApproved"],
  refusalHarnessUnavailable: ["chat", "localRun", "refusalHarnessUnavailable"],
  refusalModelUnavailable: ["chat", "localRun", "refusalModelUnavailable"],
  refusalNoComputer: ["chat", "localRun", "refusalNoComputer"],
  refusalPermissionUnavailable: [
    "chat",
    "localRun",
    "refusalPermissionUnavailable",
  ],
  refusalReasoningEffortUnavailable: [
    "chat",
    "localRun",
    "refusalReasoningEffortUnavailable",
  ],
  refusalTooLarge: ["chat", "localRun", "refusalTooLarge"],
  sendErrorEmptyCompletion: ["chat", "sendErrorEmptyCompletion"],
  sendErrorLoopDetected: ["chat", "sendErrorLoopDetected"],
  sendErrorModelUnavailable: ["chat", "sendErrorModelUnavailable"],
  sendErrorProviderBilling: ["chat", "sendErrorProviderBilling"],
  sendErrorProviderCredentialsRejected: [
    "chat",
    "sendErrorProviderCredentialsRejected",
  ],
  sendErrorProviderUnavailable: ["chat", "sendErrorProviderUnavailable"],
  sendErrorQuotaExhausted: ["chat", "sendErrorQuotaExhausted"],
  sendErrorStreamIncomplete: ["chat", "sendErrorStreamIncomplete"],
  sendErrorTurnTooLarge: ["chat", "sendErrorTurnTooLarge"],
} as const satisfies WebKeysOf<MobileMessages["chat"]["failure"]>;

/** Where the web keeps what it tells someone who may change the AI settings;
 *  where to change them only the phone says. */
const WEB_ACCOUNT_FAILURE_KEYS = {
  billing: ["ai", "accountFailure", "billing"],
  key: ["ai", "accountFailure", "key"],
  openAICompatible: [
    "organization",
    "aiConfig",
    "openAICompatible",
    "provider",
  ],
} as const satisfies WebKeysOf<
  Omit<MobileMessages["chat"]["accountFailure"], "whereToChange">
>;

/** A catalogue node with a web key path in place of each message. */
type WebKeysOf<TNode> = {
  readonly [K in keyof TNode]: TNode[K] extends string
    ? readonly string[]
    : WebKeysOf<TNode[K]>;
};

/** The web's message for each phrase, in the phone catalogue's shape. */
const webMessages = (web: unknown, keys: unknown): unknown =>
  Array.isArray(keys)
    ? at(web, keys)
    : Object.fromEntries(
        Object.entries(v.parse(nodeSchema, keys)).map(([key, node]) => [
          key,
          webMessages(web, node),
        ]),
      );

// A chat on the phone reads as the same chat on the web: each step under
// the title the web gives it, each run summed up in the web's words.
describe("an answer's steps", () => {
  test.each(UI_LOCALES)("are titled in %s as on the web", (locale) => {
    const web = webCatalog(locale);
    const { chat } = CATALOGS[locale];
    expect(Object.keys(chat.tool).toSorted()).toEqual(
      [...CHAT_TOOL_LABELS].toSorted(),
    );
    for (const [label, title] of Object.entries(chat.tool)) {
      expect({
        label,
        title: at(web, WEB_TITLE_KEYS[label] ?? ["chat", "tool", label]),
      }).toEqual({ label, title });
    }
    // A code step is titled by the research it does, from the same rules
    // the web uses (`codeStepResearch`), in the web's words.
    expect(Object.keys(chat.toolResearch).toSorted()).toEqual(
      [...CODE_TOOL_RESEARCHES].toSorted(),
    );
    expect(webMessages(web, WEB_RESEARCH_TITLE_KEYS)).toEqual(
      chat.toolResearch,
    );
    expect(at(web, ["chat", "processSummary"])).toEqual(chat.processSummary);
    expect(at(web, ["common", "stepCount"])).toBe(chat.stepCount);
    // Each phrase a run's summary is made of (`summarizeProcessRun`), read
    // where the phone keeps it, in the web's words.
    for (const phrase of PROCESS_SUMMARY_PHRASES) {
      const phone = at(chat, phoneSummaryKey(phrase));
      expect({ phrase, phone }).toEqual({
        phrase,
        phone: at(web, webSummaryKey(phrase)),
      });
      expect(typeof phone).toBe("string");
    }
    expect(at(web, ["chat", "reasoning"])).toBe(chat.reasoning);
    expect(at(web, ["chat", "historyTrimmed"])).toBe(chat.historyTrimmed);
    expect(webMessages(web, WEB_LOCAL_RUN_KEYS)).toEqual(chat.localRun);
    expect(webMessages(web, WEB_RUN_ON_KEYS)).toEqual(chat.runOn);
  });
});

// A failed answer reads as on the web: the same reason for each kind of
// failure, under the web's button that sends the message again.
describe("a failed answer", () => {
  test.each(UI_LOCALES)("says why in %s as the web does", (locale) => {
    const web = webCatalog(locale);
    const { chat } = CATALOGS[locale];
    expect(webMessages(web, WEB_FAILURE_KEYS)).toEqual(chat.failure);
    const { whereToChange, ...accountFailure } = chat.accountFailure;
    expect(webMessages(web, WEB_ACCOUNT_FAILURE_KEYS)).toEqual(accountFailure);
    expect(whereToChange).not.toBe("");
    expect(at(web, ["chat", "emptyReply"])).toEqual(chat.emptyReply);
    expect(at(web, ["chat", "resend"])).toBe(chat.resend);
  });

  test("places the two values of a learned fix as it places a moved file's paths", () => {
    // Both are isolated and directed alike, so one phrase is one order.
    for (const locale of UI_LOCALES) {
      const { chat, settings } = CATALOGS[locale];
      expect(settings.dictationLearnedFix).toBe(chat.localRun.fileMoved);
    }
  });

  test("gives each failure kind the text the web gives it", () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- the app cannot import the web app, so each holds its own copy
    const webSource = readFileSync(
      path.join(REPO_ROOT, "apps/web/src/lib/errors/ai-failure.ts"),
      "utf-8",
    );
    for (const kind of AI_ERROR_KINDS) {
      const webKey = new RegExp(
        String.raw`\[AI_FAILURE_CODES\.${kind}\]:\s*"([\w.]+)"`,
        "u",
      ).exec(webSource)?.[1];
      expect({ kind, webKey }).toEqual({
        kind,
        webKey: WEB_FAILURE_KEYS[CHAT_FAILURE_KEYS[kind]].join("."),
      });
    }
  });
});

/** Where the web keeps each string of the phone's chat queue. */
const WEB_QUEUE_KEYS = {
  notice: ["chat", "queuedNotice"],
  prompt: ["chat", "queuePrompt"],
  sendNow: ["chat", "sendQueuedMessageNow"],
  remove: ["chat", "cancelQueuedMessage"],
  edit: ["common", "edit"],
  moveUp: ["common", "moveUp"],
  moveDown: ["common", "moveDown"],
  cancel: ["common", "cancel"],
  attachments: ["chat", "queuedAttachmentCount"],
  actions: ["chat", "queue", "actions"],
  notSent: ["chat", "queue", "notSent"],
  notSentComputerAway: ["chat", "queue", "notSentComputerAway"],
  pause: ["chat", "queue", "pause"],
  resume: ["chat", "queue", "resume"],
  replaceTitle: ["chat", "queue", "replaceTitle"],
  replaceDescription: ["chat", "queue", "replaceDescription"],
  noLongerQueued: ["chat", "queue", "noLongerQueued"],
  held: {
    computer_away_expired: ["chat", "queue", "heldComputerAwayExpired"],
    "turn-failed": ["chat", "queue", "heldTurnFailed"],
    "turn-interrupted": ["chat", "queue", "heldTurnInterrupted"],
    member: ["chat", "queue", "heldByMember"],
    "send-refused": ["chat", "queue", "heldSendRefused"],
    "usage-limit": ["chat", "queue", "heldUsageLimit"],
    "computer-away": ["chat", "queue", "heldComputerAway"],
  },
} as const satisfies {
  readonly [Key in keyof MobileMessages["chat"]["queue"]]: unknown;
};

// The queue reads as on the web: the same notices, actions and reasons.
describe("a chat's queue", () => {
  test.each(UI_LOCALES)("is worded in %s as on the web", (locale) => {
    const web = webCatalog(locale);
    const { chat } = CATALOGS[locale];
    expect(webMessages(web, WEB_QUEUE_KEYS)).toEqual(chat.queue);
  });
});
