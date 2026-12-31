/** What a question asked with an earlier version of a document on screen reads. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_EDIT_APPLY_MODE } from "@stll/api-contract";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { SUGGEST_CHANGES_TOOL_NAME } from "@/api/handlers/chat/tools/folio-agent-tools";
import {
  createShownVersionChats,
  holds,
  NOT_CURRENT,
  PERSON,
} from "@/api/tests/helpers/shown-version-chats";

// timeout: each test drives a whole chat turn on a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
const { askAbout } = createShownVersionChats(testState);

const EARLIER_SENDS = Object.values(CHAT_SEND_MODE).flatMap((sendMode) => [
  ...(["none", ...Object.values(CHAT_EDIT_APPLY_MODE)] as const).map(
    (edits) => ({ edits, format: "word" as const, sendMode }),
  ),
  { edits: "none" as const, format: "pdf" as const, sendMode },
]);

describe("a question about the version on screen", () => {
  test("reads the current version while that one is on screen, and says nothing of versions", async () => {
    const { answeredFromVersion, given, read } = await askAbout({
      edits: "none",
      format: "word",
      onScreen: "current",
      sendMode: CHAT_SEND_MODE.rawOverride,
    });

    expect(answeredFromVersion).toBeUndefined();
    expect(holds(read)).toEqual({ earlier: false, current: true });
    expect(read).not.toContain("versionRead");
    expect(given).not.toContain("VERSION ON SCREEN");
  });

  // One send answers every question asked of it: each whole turn costs memory
  // that the process keeps.
  test.each(EARLIER_SENDS)(
    "reads the earlier version, names it, and shows the model what the message may ($format, $sendMode, edits: $edits)",
    async (send) => {
      const { answeredFromVersion, given, read, seen } = await askAbout({
        onScreen: "earlier",
        ...send,
      });
      expect(answeredFromVersion).toBe(1);
      const asItIs = send.sendMode === CHAT_SEND_MODE.rawOverride;

      expect(holds(given).current).toBe(false);
      expect(given).toContain("The user has version 1 of this file open");
      expect(holds(read)).toEqual({ earlier: true, current: false });
      expect(read).toContain(NOT_CURRENT);
      expect(holds(seen)).toEqual({ earlier: true, current: false });
      // The member's own chat names the person; the model may not see them.
      expect(read).toContain(PERSON);
      expect(seen.includes("Vrbicky")).toBe(asItIs);
      // The model holds this in both requests of the turn.
      expect(
        given.includes("The exact historical version of the active file"),
      ).toBe(asItIs && send.format === "pdf");
    },
  );

  test.each([
    { onScreen: "current", offersEdit: true },
    { onScreen: "earlier", offersEdit: false },
  ] as const)(
    "an automatic edit with the $onScreen version on screen is offered: $offersEdit",
    async ({ offersEdit, onScreen }) => {
      const { offered } = await askAbout({
        edits: CHAT_EDIT_APPLY_MODE.auto,
        format: "word",
        onScreen,
        sendMode: CHAT_SEND_MODE.rawOverride,
      });

      expect(offered.includes(SUGGEST_CHANGES_TOOL_NAME)).toBe(offersEdit);
    },
  );
});
