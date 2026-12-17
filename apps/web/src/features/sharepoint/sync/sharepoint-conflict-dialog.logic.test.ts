import { describe, expect, test } from "bun:test";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_REASON,
} from "@stll/api-contract/sharepoint";

import {
  SHAREPOINT_EDITOR_NOTICE,
  SHAREPOINT_LOCKED_KEY,
  SHAREPOINT_PUSH_PLAN,
  SHAREPOINT_PUSH_REFUSAL,
  sharepointConflictPrompt,
  sharepointEditorNotice,
  sharepointPushPlan,
  sharepointPushRefusal,
} from "./sharepoint-conflict-dialog.logic";

const WRITER = {
  sync: SHAREPOINT_SYNC_AVAILABILITY.available,
  connection: {
    status: "connected",
    capabilities: ["files.read", "files.readwrite"],
  },
  enabledCapabilities: ["files.read", "files.readwrite"],
  linkMode: SHAREPOINT_FILE_LINK_MODE.synced,
} as const;

describe("pushing a published version", () => {
  test("pushes a synced link with the member's own write grant", () => {
    expect(sharepointPushPlan(WRITER)).toBe(SHAREPOINT_PUSH_PLAN.push);
  });

  test.each([
    ["a snapshot link", { linkMode: SHAREPOINT_FILE_LINK_MODE.snapshot }],
    ["a document without a link", { linkMode: null }],
    [
      "a member who granted reading only",
      { connection: { status: "connected", capabilities: ["files.read"] } },
    ],
    [
      "a member who must sign in again",
      {
        connection: {
          status: "reconnect_required",
          capabilities: ["files.read", "files.readwrite"],
        },
      },
    ],
    ["a member without a connection", { connection: null }],
    [
      "a member whose grant outlives the organization's permission to save",
      { enabledCapabilities: ["files.read"] },
    ],
    [
      "a deployment that does not keep files up to date",
      { sync: SHAREPOINT_SYNC_AVAILABILITY.unavailable },
    ],
  ] as const)("leaves SharePoint alone for %s", (_case, change) => {
    expect(sharepointPushPlan({ ...WRITER, ...change })).toBe(
      SHAREPOINT_PUSH_PLAN.skip,
    );
  });

  test("a changed file asks for a decision, a locked one waits, anything else fails", () => {
    expect(sharepointPushRefusal(SHAREPOINT_REFUSAL_CODE.remoteChanged)).toBe(
      SHAREPOINT_PUSH_REFUSAL.conflict,
    );
    expect(sharepointPushRefusal(SHAREPOINT_REFUSAL_CODE.remoteLocked)).toBe(
      SHAREPOINT_PUSH_REFUSAL.locked,
    );
    expect(sharepointPushRefusal(SHAREPOINT_REFUSAL_CODE.quotaExceeded)).toBe(
      SHAREPOINT_PUSH_REFUSAL.failed,
    );
    expect(sharepointPushRefusal(undefined)).toBe(
      SHAREPOINT_PUSH_REFUSAL.failed,
    );
  });
});

describe("the conflict prompt", () => {
  const ALL_DECISIONS = Object.values(SHAREPOINT_SYNC_CONFLICT_DECISION);

  test("offers the API's decisions with comparing first", () => {
    const prompt = sharepointConflictPrompt({
      reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged,
      remoteVersionId: "remote",
      decisions: ALL_DECISIONS.toReversed(),
    });

    expect(prompt.messageKey).toBe("sharepoint.conflict.changed");
    expect(prompt.choices.map(({ decision }) => decision)).toEqual([
      SHAREPOINT_SYNC_CONFLICT_DECISION.compared,
      SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
      SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
    ]);
  });

  test("never offers a decision the API does not take now", () => {
    const prompt = sharepointConflictPrompt({
      reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged,
      remoteVersionId: "remote",
      decisions: [
        SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
        SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
      ],
    });

    expect(prompt.choices.map(({ decision }) => decision)).toEqual([
      SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
      SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
    ]);
  });

  test("while SharePoint's file is not a version yet, says why and offers what needs no comparison, saying a changed file still arrives", () => {
    const waiting = [
      SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
      SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
    ];
    const locked = sharepointConflictPrompt({
      reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteLocked,
      remoteVersionId: null,
      decisions: waiting,
    });
    const changed = sharepointConflictPrompt({
      reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged,
      remoteVersionId: null,
      decisions: waiting,
    });

    expect(locked.messageKey).toBe(SHAREPOINT_LOCKED_KEY);
    expect(changed.messageKey).toBe("sharepoint.conflict.waiting");
    for (const prompt of [locked, changed]) {
      expect(prompt.choices.map(({ decision }) => decision)).toEqual(waiting);
    }
    expect(changed.choices.map(({ descriptionKey }) => descriptionKey)).toEqual(
      [
        "sharepoint.conflict.keepBothWaitingDescription",
        "sharepoint.conflict.dismissWaitingDescription",
      ],
    );
    expect(locked.choices.map(({ descriptionKey }) => descriptionKey)).toEqual([
      "sharepoint.conflict.keepBothDescription",
      "sharepoint.conflict.dismissDescription",
    ]);
  });
});

describe("the editor notice", () => {
  test("an open conflict wins over the link status", () => {
    expect(
      sharepointEditorNotice({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        openConflicts: 1,
      }),
    ).toBe(SHAREPOINT_EDITOR_NOTICE.conflict);
  });

  test.each([
    [SHAREPOINT_FILE_LINK_STATUS.remoteAhead, SHAREPOINT_EDITOR_NOTICE.changed],
    [SHAREPOINT_FILE_LINK_STATUS.pushRefused, SHAREPOINT_EDITOR_NOTICE.changed],
    [SHAREPOINT_FILE_LINK_STATUS.inSync, SHAREPOINT_EDITOR_NOTICE.none],
    [SHAREPOINT_FILE_LINK_STATUS.pushBlocked, SHAREPOINT_EDITOR_NOTICE.none],
  ] as const)("a %s link without conflicts shows %s", (status, notice) => {
    expect(sharepointEditorNotice({ status, openConflicts: 0 })).toBe(notice);
  });
});
