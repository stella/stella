import { describe, expect, test } from "bun:test";

import {
  createMessageActions,
  type SelectionReport,
} from "@/hooks/message-actions.logic";
import { OutlookError } from "@/lib/outlook-error";
import type { SelectedItem, SelectedMessage } from "@/outlook";
import type { MailSnapshot } from "@/types";

const SNAPSHOT: MailSnapshot = {
  attachments: { items: [], status: "available" },
  bcc: [],
  bodyHtml: "",
  bodyText: "",
  cc: [],
  conversationId: null,
  draftKind: "reply",
  fieldsKey: "",
  fileSupport: { source: "rebuilt", status: "available" },
  from: null,
  internetMessageId: null,
  itemInstanceKey: "item-0",
  itemId: null,
  mode: "compose",
  sentAt: null,
  subject: "",
  to: [],
  userEmail: null,
};
const SELECTED: SelectedItem = { assertSelected: () => undefined, item: null };
const SAME: SelectedMessage = { selected: SELECTED, type: "same" };

/** An owner whose comparisons the test answers. */
const harness = () => {
  const { run } = createMessageActions();
  const reports: SelectionReport[] = [];
  let shown = SNAPSHOT.itemInstanceKey;
  return {
    press: async <T>(
      name: string,
      compared: Promise<SelectedMessage>,
      action: () => Promise<T>,
    ) =>
      await run({
        action,
        compare: async () => await compared,
        isShown: ({ itemInstanceKey }) => itemInstanceKey === shown,
        name,
        report: (selection) => {
          reports.push(selection);
        },
        snapshot: SNAPSHOT,
      }),
    reports,
    show: (itemInstanceKey: string) => {
      shown = itemInstanceKey;
    },
  };
};

describe("createMessageActions", () => {
  test("runs two presses on one action once, until it has ended", async () => {
    const { press } = harness();
    const compared = Promise.withResolvers<SelectedMessage>();
    const answer = Promise.withResolvers<string>();
    let runs = 0;
    const ask = async () => {
      runs += 1;
      return await answer.promise;
    };

    const first = press("ask", compared.promise, ask);
    expect(await press("ask", Promise.resolve(SAME), ask)).toEqual({
      type: "busy",
    });
    compared.resolve(SAME);
    answer.resolve("Yes.");
    expect(await first).toEqual({ type: "done", value: "Yes." });
    expect(runs).toBe(1);

    await press("ask", Promise.resolve(SAME), ask);
    expect(runs).toBe(2);
  });

  test("lets another action run beside it, and gives a refused one back", async () => {
    const { press } = harness();
    const held = Promise.withResolvers<SelectedMessage>();
    const asked = press(
      "ask",
      held.promise,
      async () => await Promise.resolve(1),
    );
    const file = async () => await Promise.resolve("filed");
    expect(
      await press("file", Promise.resolve({ type: "edited" }), file),
    ).toEqual({ reason: "edited", type: "refused" });
    expect(await press("file", Promise.resolve(SAME), file)).toEqual({
      type: "done",
      value: "filed",
    });
    held.resolve(SAME);
    expect(await asked).toEqual({ type: "done", value: 1 });
  });

  test("says nothing and does nothing once the pane shows another message", async () => {
    for (const settle of [
      async () => await Promise.resolve(SAME),
      async () => await Promise.resolve<SelectedMessage>({ type: "other" }),
      async () => await Promise.reject(new OutlookError({ message: "" })),
    ]) {
      const { press, reports, show } = harness();
      let acted = false;
      show("item-1");
      expect(
        await press("ask", settle(), async () => {
          acted = true;
          await Promise.resolve();
        }),
      ).toEqual({ reason: "stale", type: "refused" });
      expect(acted).toBe(false);
      expect(reports).toEqual([]);
    }
  });

  test("tells a message that cannot be read from one that moved", async () => {
    const { press, reports } = harness();
    const failing = async (code: "selection-moved" | "unanswered") =>
      await press("place", Promise.resolve(SAME), async () => {
        await Promise.resolve();
        throw new OutlookError({ code, message: "" });
      });
    expect(await failing("selection-moved")).toEqual({
      reason: "other",
      type: "refused",
    });
    expect(await failing("unanswered")).toEqual({
      reason: "unreadable",
      type: "refused",
    });
    expect(reports).toEqual(["same", "other", "same", "unreadable"]);
  });

  test("hands any other failure to the caller and gives the action back", async () => {
    const { press } = harness();
    const failure = new OutlookError({ message: "No clipboard." });
    const failed: unknown = await press(
      "place",
      Promise.resolve(SAME),
      async () => await Promise.reject(failure),
    ).catch((error: unknown) => error);
    expect(failed).toBe(failure);
    expect(
      await press(
        "place",
        Promise.resolve(SAME),
        async () => await Promise.resolve(1),
      ),
    ).toEqual({ type: "done", value: 1 });
  });
});
