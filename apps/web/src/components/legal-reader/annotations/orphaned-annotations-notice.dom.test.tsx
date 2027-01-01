import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { OrphanedReaderAnnotation } from "@/components/legal-reader/annotations/reader-annotation-placement.logic";
import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
const { ToastProvider } = await import("@stll/ui/toast");
const { OrphanedAnnotationsNotice } =
  await import("@/components/legal-reader/annotations/orphaned-annotations-notice");

afterEach(cleanup);

afterAll(async () => {
  await unregisterDomEnvironment();
});

const orphanedMark = (
  kind: "comment" | "highlight",
): OrphanedReaderAnnotation => ({
  annotation: {
    authorId: "author-1",
    authorImage: null,
    authorName: "Reader One",
    blockAnchorId: "p-1",
    body: kind === "comment" ? "Check the notice period." : null,
    color: kind === "highlight" ? "yellow" : null,
    createdAt: "2026-03-10T08:00:00Z",
    endOffset: 12,
    groupId: null,
    id: toSafeId<"legalReaderAnnotation">("mark-1"),
    kind,
    mine: true,
    quote: "within thirty days",
    quotePrefix: "Notice is given ",
    quoteSuffix: " of receipt.",
    startOffset: 0,
    style: kind === "highlight" ? "underline" : null,
    updatedAt: "2026-03-10T08:00:00Z",
    visibility: "private",
  },
  reason: "section_removed",
});

const renderNotice = (
  kind: "comment" | "highlight",
  run: (id: string) => Promise<unknown>,
  quote = "within thirty days",
) => {
  const mark = orphanedMark(kind);
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ToastProvider closeLabel={messages.common.close}>
        <OrphanedAnnotationsNotice
          orphaned={[{ ...mark, annotation: { ...mark.annotation, quote } }]}
          removal={{ type: "permanent", run }}
        />
      </ToastProvider>
    </IntlProvider>,
  );
  fireEvent.click(view.getByRole("button", { expanded: false }));
  return view;
};

test("a comment that cannot come back is removed only after the question", async () => {
  const removed: string[] = [];
  let refuse = true;
  const view = renderNotice("comment", async (id) => {
    removed.push(id);
    if (refuse) {
      throw new Error("offline");
    }
  });

  fireEvent.click(view.getByRole("button", { name: messages.common.remove }));
  const dialog = await view.findByRole("alertdialog");
  expect(removed).toEqual([]);

  const confirm = within(dialog).getByRole("button", {
    name: messages.common.deleteComment,
  });
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect((await within(dialog).findByRole("alert")).textContent).toContain(
    messages.errors.actionFailed,
  );

  refuse = false;
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect(removed).toEqual(["mark-1", "mark-1"]);
});

test("a mark without its paragraph shows the words it was saved with", () => {
  // A raised 25 after 10: the paragraph that says so is gone.
  const view = renderNotice("highlight", async () => undefined, "1025 Bq");
  expect(view.getByText("1025 Bq")).toBeTruthy();
});

test("a highlight that was not removed says so", async () => {
  const view = renderNotice("highlight", async () => {
    throw new Error("offline");
  });

  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.remove }));
  });

  expect(view.queryByRole("alertdialog")).toBeNull();
  expect(await view.findByText(messages.errors.actionFailed)).toBeTruthy();
});
