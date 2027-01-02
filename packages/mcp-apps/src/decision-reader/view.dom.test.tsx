import { render } from "@testing-library/react";
import { panic } from "better-result";
import { expect, test } from "bun:test";

import type { ProvisionPreview } from "../shared/generated/contracts";
import { createReaderController } from "./controller";
import { readerMessages } from "./messages";
import { ReaderView } from "./view";

type ReaderBridge = NonNullable<Parameters<typeof createReaderController>[0]>;

const DOCUMENT_ID = "00000000-0000-4000-8000-000000000001";

test("a provision opened beside the decision says what its act's text lacks", async () => {
  const preview = {
    url: null,
    country: "CZE",
    documentId: DOCUMENT_ID,
    language: "cs",
    anchorId: "par_1",
    citedAnchorId: null,
    headings: [],
    heading: null,
    blocks: [{ id: "b1", anchorId: "par_1", text: "First rule." }],
    otherGaps: [{ kind: "most-of-act", anchorId: "act" }],
  } satisfies ProvisionPreview;
  const snapshot = {
    context: { locale: "en" },
    input: {},
    tool: "open_case_law_decision",
    result: { status: "idle" },
  } as const satisfies ReturnType<ReaderBridge["getSnapshot"]>;
  const host = createReaderController({
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    requestTool: async () =>
      await Promise.resolve({ content: [], structuredContent: preview }),
    requestFullscreen: async () => undefined,
    requestInline: async () => undefined,
    connect: async () => undefined,
    supportsTools: () => true,
    call: async () => undefined,
    openLink: async () => undefined,
    retry: async () => undefined,
    detached: () => panic("Nothing detached is expected"),
  });
  await host.loadPreview({ document_id: DOCUMENT_ID, anchor: "par_1" });

  const view = render(<ReaderView host={host} />);
  expect(view.container.textContent).toContain("First rule.");
  expect(
    view.container.querySelector('[data-slot="gap-around"]')?.textContent,
  ).toBe(readerMessages("en")["statutes.textGap.mostOfAct"]);
});
