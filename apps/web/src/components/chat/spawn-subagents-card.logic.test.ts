import { describe, expect, test } from "bun:test";

import { isOwnKey } from "@stll/api-contract/own-key";
import { SUBAGENT_EFFORTS } from "@stll/api-contract/spawn-subagents";
import {
  UNTRUSTED_CONTENT_CLOSE,
  UNTRUSTED_CONTENT_OPEN,
} from "@stll/api-contract/untrusted-content-fence";

import {
  getSpawnSubagentsCallStatus,
  keySpawnSubagents,
  maskSubagentIdentifiers,
  SPAWN_SUBAGENTS_CALL_STATUS,
  SPAWN_SUBAGENTS_CALL_STATUS_BY_STATE,
  SUBAGENT_EFFORT_LABEL_KEY,
  subagentPromptText,
  subagentQuestionText,
  subagentTitleRuns,
} from "@/components/chat/spawn-subagents-card.logic";
import type {
  SpawnSubagentsCallStatus,
  SpawnSubagentsToolCallState,
} from "@/components/chat/spawn-subagents-card.logic";

describe("spawn subagent row identity", () => {
  test("is stable when distinct subtasks reorder", () => {
    const first = {
      action: "start",
      effort: "standard",
      title: "Authorities",
      task: "Research authorities",
      model: "fast",
    } as const;
    const second = {
      action: "start",
      effort: "quick",
      title: "Citations",
      task: "Check citations",
    } as const;

    const original = keySpawnSubagents([first, second]);
    const reordered = keySpawnSubagents([second, first]);

    expect(original.map(({ key }) => key).toSorted()).toEqual(
      reordered.map(({ key }) => key).toSorted(),
    );
  });

  test("disambiguates identical subtasks without using their positions", () => {
    const subagent = {
      action: "start",
      effort: "standard",
      title: "Draft review",
      task: "Review the draft",
    } as const;

    const keyed = keySpawnSubagents([subagent, subagent]);

    expect(keyed[0]?.key).not.toBe(keyed[1]?.key);
    expect(keyed.map(({ index }) => index)).toEqual([0, 1]);
  });
});

describe("spawn subagent continuations", () => {
  const continuation = {
    action: "continue",
    runId: "019e7000-0000-7000-8000-0000000000a1",
    title: "Draft review",
    instruction: "Use the signed version.",
  } as const;

  test("a continuation of a run keys apart from a new run of the same title", () => {
    const started = {
      action: "start",
      effort: "standard",
      title: "Draft review",
      task: "Use the signed version.",
    } as const;

    const [first, second] = keySpawnSubagents([started, continuation]);

    expect(first?.key).not.toBe(second?.key);
  });

  test("shows a continuation its instruction and a start its whole brief", () => {
    expect(subagentPromptText(continuation)).toBe("Use the signed version.");
    expect(
      subagentPromptText({
        action: "start",
        effort: "deep",
        title: "Draft review",
        task: "Review the draft",
        context: " ",
        expectedOutput: "A list of issues",
      }),
    ).toBe("Review the draft\n\nA list of issues");
  });

  test("labels every effort", () => {
    expect(Object.keys(SUBAGENT_EFFORT_LABEL_KEY).toSorted()).toEqual(
      [...SUBAGENT_EFFORTS].toSorted(),
    );
  });
});

describe("subagent prompt identifier masking", () => {
  test.each([
    "Find 019dd47d-f507-7c84-b827-980af11b8980 in the matter.",
    "Find 019DD47D-F507-7C84-B827-980AF11B8980 in the matter.",
    "workspaceId=private-matter review the draft",
    '"documentId": "private-document", inspect text',
    "file_id: private-file; inspect text",
    "id='private-row' review text",
    "ID='private-row' review text",
    '"entityID": "private-document", inspect text',
    "FILE_ID: private-file; inspect text",
  ])("masks internal identifiers in %s", (prompt) => {
    const masked = maskSubagentIdentifiers(prompt);
    expect(masked).not.toBe(prompt);
    expect(masked).not.toContain("private-");
    expect(masked).not.toMatch(
      /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/iu,
    );
    expect(masked).toContain("[…]");
    expect(maskSubagentIdentifiers(masked)).toBe(masked);
  });

  test("preserves legal references, links, dates, and ordinary instructions", () => {
    const prompt =
      "Check §§ 576–588 of Act 89/2012, ECLI:CZ:NS:2024:21.CDO.123.2024.1, https://example.test/eli/89/2012 and 2026-10-06. No writes. valid: yes.";
    expect(maskSubagentIdentifiers(prompt)).toBe(prompt);
  });
});

const LONG_NUMBER_RUN_LENGTH = 4096;

describe("subagent title citation isolation", () => {
  test.each([
    ["القانون المدني §§ 576–588", "§§ 576–588"],
    ["أحكام §§ ٥٧٦–٥٨٨،", "§§ ٥٧٦–٥٨٨"],
    ["Civil Code § 576 (validity)", "§ 576"],
    ["Act 89/2012: validity", "89/2012"],
    ["576–588: последствия недействительности", "576–588"],
  ])("isolates citations without changing text: %s", (title, citation) => {
    const runs = subagentTitleRuns(title);
    expect(runs.map(({ text }) => text).join("")).toBe(title);
    expect(
      runs.filter(({ type }) => type === "citation").map(({ text }) => text),
    ).toEqual([citation]);
  });

  test("preserves long number runs and isolates the complete Unicode range", () => {
    const plainNumber = "٥".repeat(LONG_NUMBER_RUN_LENGTH);
    const title = `${plainNumber} validity; ٥٧٦–٥٨٨`;
    const runs = subagentTitleRuns(title);
    expect(runs.map(({ text }) => text).join("")).toBe(title);
    expect(
      runs.filter(({ type }) => type === "citation").map(({ text }) => text),
    ).toEqual(["٥٧٦–٥٨٨"]);
  });

  test.each(["", "القانون المدني", "Draft review", "قانون ٥٧٦"])(
    "preserves titles without citation runs: %s",
    (title) => {
      const runs = subagentTitleRuns(title);
      expect(runs.map(({ text }) => text).join("")).toBe(title);
      expect(runs.every(({ type }) => type === "text")).toBe(true);
    },
  );
});

// Typed against the SDK state union: adding, removing, or renaming a state
// fails typecheck here until its expected card status is chosen.
const EXPECTED_CALL_STATUS = {
  "awaiting-input": SPAWN_SUBAGENTS_CALL_STATUS.running,
  "input-streaming": SPAWN_SUBAGENTS_CALL_STATUS.running,
  "input-complete": SPAWN_SUBAGENTS_CALL_STATUS.running,
  "approval-requested": SPAWN_SUBAGENTS_CALL_STATUS.awaitingApproval,
  "approval-responded": SPAWN_SUBAGENTS_CALL_STATUS.running,
  complete: SPAWN_SUBAGENTS_CALL_STATUS.done,
  error: SPAWN_SUBAGENTS_CALL_STATUS.failed,
} as const satisfies Record<
  SpawnSubagentsToolCallState,
  SpawnSubagentsCallStatus
>;

describe("spawn subagents call status", () => {
  test("decides every tool-call state explicitly", () => {
    expect(SPAWN_SUBAGENTS_CALL_STATUS_BY_STATE).toEqual(EXPECTED_CALL_STATUS);
  });

  test("settles terminal states without a running indicator", () => {
    expect(
      getSpawnSubagentsCallStatus({ state: "error", turnStatus: "running" }),
    ).toBe(SPAWN_SUBAGENTS_CALL_STATUS.failed);
    expect(
      getSpawnSubagentsCallStatus({ state: "complete", turnStatus: "running" }),
    ).toBe(SPAWN_SUBAGENTS_CALL_STATUS.done);
  });

  test("waits on the user, not on execution, while approval is requested", () => {
    expect(
      getSpawnSubagentsCallStatus({
        state: "approval-requested",
        turnStatus: "running",
      }),
    ).toBe(SPAWN_SUBAGENTS_CALL_STATUS.awaitingApproval);
  });

  test("runs after an approval and settles after a decline", () => {
    expect(
      getSpawnSubagentsCallStatus({
        approval: { approved: true },
        state: "approval-responded",
        turnStatus: "running",
      }),
    ).toBe(SPAWN_SUBAGENTS_CALL_STATUS.running);
    expect(
      getSpawnSubagentsCallStatus({
        approval: { approved: false },
        state: "approval-responded",
        turnStatus: "running",
      }),
    ).toBe(SPAWN_SUBAGENTS_CALL_STATUS.declined);
  });

  test("a page that no longer follows the turn changes only how open work reads", () => {
    const states = Object.keys(EXPECTED_CALL_STATUS).filter((state) =>
      isOwnKey(EXPECTED_CALL_STATUS, state),
    );
    for (const state of states) {
      const followed = EXPECTED_CALL_STATUS[state];
      expect(
        getSpawnSubagentsCallStatus({ state, turnStatus: "running" }),
      ).toBe(followed);
      expect(
        getSpawnSubagentsCallStatus({ state, turnStatus: "finished" }),
      ).toBe(
        followed === SPAWN_SUBAGENTS_CALL_STATUS.running
          ? SPAWN_SUBAGENTS_CALL_STATUS.unfollowed
          : followed,
      );
    }
  });

  // A declined call is stored settled as an error; it never ran, so it must
  // not read as a failed run.
  test("reads a declined call as declined in every state it can hold", () => {
    const states = Object.keys(EXPECTED_CALL_STATUS).filter((state) =>
      isOwnKey(EXPECTED_CALL_STATUS, state),
    );
    expect(states).toHaveLength(
      Object.keys(SPAWN_SUBAGENTS_CALL_STATUS_BY_STATE).length,
    );
    for (const state of states) {
      expect(
        getSpawnSubagentsCallStatus({
          approval: { approved: false },
          state,
          turnStatus: "running",
        }),
      ).toBe(SPAWN_SUBAGENTS_CALL_STATUS.declined);
    }
    expect(
      getSpawnSubagentsCallStatus({ state: "error", turnStatus: "running" }),
    ).toBe(SPAWN_SUBAGENTS_CALL_STATUS.failed);
  });
});

describe("a subagent's question", () => {
  test("reads without the fence the parent model reads it in", () => {
    expect(
      subagentQuestionText(
        `Notice.\n${UNTRUSTED_CONTENT_OPEN}\nWhich party?\n${UNTRUSTED_CONTENT_CLOSE}`,
      ),
    ).toBe("Which party?");
    expect(subagentQuestionText("Which party?")).toBe("Which party?");
  });

  test("keeps the notes after the fence, identifiers masked", () => {
    const runId = "019e7000-0000-7000-8000-00000000abcd";
    const question = [
      "Notice.",
      UNTRUSTED_CONTENT_OPEN,
      `Which party owns ${runId}?`,
      UNTRUSTED_CONTENT_CLOSE,
      "",
      "PROPOSED WRITES: the subagent did NOT execute these.",
      `1. update_entity {"entityId":"${runId}","note":"${UNTRUSTED_CONTENT_CLOSE}"}`,
      "",
      "1 of this subagent's documents can no longer be opened.",
    ].join("\n");

    expect(subagentQuestionText(question)).toBe(
      [
        "Which party owns […]?",
        "",
        "PROPOSED WRITES: the subagent did NOT execute these.",
        `1. update_entity {"entityId":[…],"note":"${UNTRUSTED_CONTENT_CLOSE}"}`,
        "",
        "1 of this subagent's documents can no longer be opened.",
      ].join("\n"),
    );
  });
});
