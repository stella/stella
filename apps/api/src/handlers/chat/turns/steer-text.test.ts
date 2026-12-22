import { describe, expect, test } from "bun:test";

import {
  DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH,
  turnTakesMessage,
} from "@stll/api-contract/desktop-runner-answers";
import { readMessageHtml } from "@stll/chat/html-to-markdown";

import { steerTextOf } from "@/api/handlers/chat/turns/steer-text";

const handed = (
  html: string,
  workspaceIds: readonly string[] = [],
): string | null => {
  const text = steerTextOf(html, workspaceIds);
  return text.isOk() ? text.value : null;
};

const refusal = (html: string) => {
  const text = steerTextOf(html, []);
  return text.isErr() ? text.error.status : null;
};

describe("the words a running turn is handed", () => {
  // The composer sends its HTML: the turn and the answer showing the message
  // read the member's words, as a sent message's are stored.
  test("are the member's words, not the composer's markup", () => {
    expect(handed("<p>Also check the annex</p>")).toBe("Also check the annex");
    expect(handed("<p>First</p><p>Second</p>")).toBe("First\n\nSecond");
    expect(handed("<p>A <strong>firm</strong> date</p>")).toBe(
      "A **firm** date",
    );
  });

  test("keep a matter the member may see as its link, and drop one they may not", () => {
    const html =
      '<p>Open <entity-mention data-id="ws_123" data-label="Alpha Matter" data-category="workspace"></entity-mention> now</p>';

    expect(handed(html, ["ws_123"])).toBe(
      "Open [Alpha Matter](#stella-workspace=ws_123) now",
    );
    expect(handed(html, [])).toBe("Open now");
  });

  test("a message that reads as nothing is refused, not handed over", () => {
    expect(refusal("<p></p>")).toBe(422);
    expect(refusal("<p>   <br></p>")).toBe(422);
  });

  test("a message that reads longer than a turn takes is refused", () => {
    // Each `*` reads as an escaped `\*`: within the request's bound as HTML,
    // past the turn's once read.
    const stars = "*".repeat(DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH / 2 + 1);
    expect(refusal(`<p>${stars}</p>`)).toBe(422);
  });

  test("the clients measure a message as the API does", () => {
    const max = DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH;
    const half = max / 2;
    for (const [html, taken] of [
      [`<p>${"a".repeat(max - 7)}</p>`, true],
      ["*".repeat(half), true],
      ["*".repeat(half + 1), false],
      [`<p>${"*".repeat(half)}</p>`, true],
      [`<p>${"*".repeat(half + 1)}</p>`, false],
      [`<ul><li><p>${"_".repeat(half - 1)}</p></li></ul>`, true],
      [`<ul><li><p>${"_".repeat(half)}</p></li></ul>`, false],
      [`<p>A &lt; B${"[".repeat(half)}</p>`, false],
    ] as const) {
      const measured = turnTakesMessage({
        sent: html,
        read: readMessageHtml(html),
      });
      expect(measured).toBe(taken);
      expect(steerTextOf(html, []).isOk()).toBe(taken);
    }
  });
});
