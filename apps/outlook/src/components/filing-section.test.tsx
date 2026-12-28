import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { toSafeId } from "@stll/api-contract/safe-id";

import { FilingSection, matterInView } from "@/components/filing-section";
import type { FileEmailState } from "@/hooks/use-file-email";
import { translator } from "@/i18n";
import type { MailSnapshot, WorkspaceSummary } from "@/types";

const matter = (id: string, name: string): WorkspaceSummary => ({
  clientName: null,
  color: null,
  id: toSafeId<"workspace">(id),
  lastActivityAt: null,
  name,
  reference: null,
});

const FILED_TO = matter("workspace-a", "Acme acquisition");
const SUGGESTED = matter("workspace-b", "Beta dispute");

const SNAPSHOT: MailSnapshot = {
  attachments: {
    items: [
      {
        contentType: "application/pdf",
        id: "a",
        isInline: false,
        name: "Annex.pdf",
        size: 1,
      },
      {
        contentType: "image/png",
        id: "b",
        isInline: true,
        name: "logo.png",
        size: 1,
      },
    ],
    status: "available",
  },
  bcc: [],
  bodyHtml: "",
  bodyText: "",
  cc: [],
  conversationId: null,
  draftKind: "reply",
  fieldsKey: "",
  fileSupport: { source: "mailbox", status: "available" },
  from: null,
  internetMessageId: null,
  itemInstanceKey: "item-0",
  itemId: null,
  mode: "read",
  sentAt: null,
  subject: "Agreement",
  to: [],
  userEmail: null,
};

const MATTERS = [FILED_TO, SUGGESTED];

type RenderOptions = Partial<
  Pick<
    ComponentProps<typeof FilingSection>,
    | "isCatchingUp"
    | "matches"
    | "matters"
    | "query"
    | "target"
    | "targetIsSuggestion"
    | "view"
  >
> & { snapshot?: Partial<MailSnapshot> };

const render = (
  saveState: FileEmailState,
  { snapshot, ...options }: RenderOptions = {},
) =>
  renderToStaticMarkup(
    <FilingSection
      isCatchingUp={false}
      isQuiet={false}
      matches={MATTERS}
      matters={{ type: "ready", workspaces: MATTERS }}
      onChoose={() => undefined}
      onFile={() => undefined}
      onQueryChange={() => undefined}
      onReloadMatters={() => undefined}
      onReread={() => undefined}
      onViewChange={() => undefined}
      query=""
      saveState={saveState}
      snapshot={{ ...SNAPSHOT, ...snapshot }}
      t={translator}
      target={SUGGESTED}
      targetIsSuggestion
      view="card"
      {...options}
    />,
  );

/** What the markup says, without its tags. */
const textOf = (html: string) =>
  html
    .replaceAll(/<[^>]+>/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();

/** The names of the buttons and links, in order. */
const actionsOf = (html: string) =>
  [...html.matchAll(/<(?<tag>a|button)\b[^>]*>(?<label>.*?)<\/\k<tag>>/gu)].map(
    ({ groups }) => textOf(groups?.["label"] ?? ""),
  );

const UNCONFIRMED: FileEmailState = {
  reason: null,
  retry: {
    attachedFiles: 0,
    pending: {
      propertyId: toSafeId<"property">("property-1"),
      uploadId: toSafeId<"pendingUpload">("upload-1"),
      workspaceId: FILED_TO.id,
    },
    skippedAttachments: [],
    source: "mailbox",
    workspace: FILED_TO,
  },
  type: "error",
};

const TOO_OLD = {
  fileSupport: { reason: "requirement-unsupported", status: "unavailable" },
} as const satisfies Partial<MailSnapshot>;

const complete = (
  skippedAttachments: readonly string[],
  attachedFiles = 1,
): Extract<FileEmailState, { type: "complete" }> => ({
  attachedFiles,
  result: {
    entityId: toSafeId<"entity">("entity-1"),
    fieldId: null,
    fileName: "email.eml",
    workspaceId: FILED_TO.id,
  },
  skippedAttachments,
  source: "rebuilt",
  type: "complete",
  workspace: FILED_TO,
});

describe("FilingSection", () => {
  test("offers the suggested matter and says what will be filed", () => {
    const html = render({ type: "idle" });
    expect(textOf(html)).toContain("Suggested matter");
    expect(html).toContain(SUGGESTED.name);
    // The picture in the text is no attachment.
    expect(html).toContain("Email and 1 attachment");
    expect(actionsOf(html)).toEqual(["Change", "File"]);
  });

  test("calls a matter chosen by hand no suggestion", () => {
    for (const view of ["card", "line"] as const) {
      const html = render(
        { type: "idle" },
        { targetIsSuggestion: false, view },
      );
      expect(html).toContain(SUGGESTED.name);
      expect(html).not.toContain("Suggested");
    }
  });

  test("calls a draft a draft, with or without attachments", () => {
    const html = render({ type: "idle" }, { snapshot: { mode: "compose" } });
    expect(html).toContain("This draft");
    expect(html).not.toContain("Email and");
  });

  test("names the matter the email was filed to, not the current suggestion", () => {
    for (const view of ["card", "line"] as const) {
      const html = render(complete([]), { view });
      expect(html).toContain(FILED_TO.name);
      expect(html).not.toContain(SUGGESTED.name);
      expect(html).toContain("Filed");
      expect(actionsOf(html).at(-1)).toBe("Open");
      expect(html).not.toContain(">Change<");
    }
  });

  test("names attachments only for an email that has them", () => {
    expect(render(complete([], 2))).toContain("Email and 2 attachments");
    expect(render(complete([], 0))).not.toContain("attachment");
  });

  test("says which pictures a filed email is without", () => {
    const text = textOf(render(complete(["logo.png"])));
    expect(text).toContain("Email and 1 attachment, without 1 picture");
    expect(textOf(render(complete([])))).not.toContain("without");
  });

  test("keeps an unconfirmed upload on its own matter until it is finished", () => {
    for (const view of ["card", "line", "picker"] as const) {
      const html = render(UNCONFIRMED, { view });
      expect(html).toContain(FILED_TO.name);
      expect(html).not.toContain(SUGGESTED.name);
      expect(html).toContain("Uploaded, not confirmed yet");
      expect(actionsOf(html)).not.toContain("Change");
      expect(actionsOf(html).at(-1)).toBe("Finish");
    }
  });

  test("questions draw on the matter in view, wherever the subject now points", () => {
    for (const state of [UNCONFIRMED, complete([])]) {
      expect(matterInView(state, SUGGESTED)).toEqual(FILED_TO);
    }
    expect(matterInView({ type: "idle" }, SUGGESTED)).toEqual(SUGGESTED);
    expect(matterInView({ type: "idle" }, null)).toBeNull();
  });

  test("tells in the folded row what filing came to", () => {
    const line = (state: FileEmailState) => render(state, { view: "line" });
    expect(textOf(line(complete(["logo.png"])))).toContain("Without 1 picture");
    expect(textOf(line(complete([])))).not.toContain("Without");
    const heard = (html: string) =>
      /<span class="contents" role="status">(.*?)<a |<span class="contents" role="status">(.*?)<button/u
        .exec(html)
        ?.at(0) ?? "";
    expect(heard(line(complete([])))).toContain("Filed");
    expect(heard(line(UNCONFIRMED))).toContain("Uploaded, not confirmed yet");
  });

  test("changes nothing but the mark while the email is on its way", () => {
    const html = render({ type: "finalizing", workspace: FILED_TO });
    expect(html).toContain(FILED_TO.name);
    expect(html).not.toContain(SUGGESTED.name);
    expect(html).toContain("Filing");
    expect(html).toContain("Email and 1 attachment");
    // The button waits in its place, so the keyboard does not lose it.
    expect(actionsOf(html)).toEqual(["File"]);
    expect(html.match(/<button\b[^>]*>/gu)?.at(0)).toContain(
      'aria-disabled="true"',
    );
  });

  test("says that filing failed, why when it is known, and offers another try", () => {
    const known = render({
      reason: "It is too large for stella.",
      retry: null,
      type: "error",
    });
    expect(known).toContain("This email was not filed");
    expect(known).toContain("too large");
    expect(actionsOf(known)).toEqual(["Change", "Try again"]);

    const line = render(
      { reason: null, retry: null, type: "error" },
      { view: "line" },
    );
    expect(line).toContain("This email was not filed");
    expect(actionsOf(line).at(-1)).toBe("Try again");
  });

  test("leads to the matter from an Outlook too old to file from", () => {
    for (const view of ["card", "line"] as const) {
      const html = render({ type: "idle" }, { snapshot: TOO_OLD, view });
      expect(html).toContain("Cannot be filed from this Outlook");
      expect(actionsOf(html).at(-1)).toBe("Open matter");
      expect(html).toContain(`/workspaces/${SUGGESTED.id}`);
      expect(actionsOf(html)).not.toContain("File");
    }
  });

  test("reads the email again when Outlook kept the attachments back", () => {
    for (const reason of ["api-unavailable", "read-failed"] as const) {
      const html = render(
        { type: "idle" },
        { snapshot: { fileSupport: { reason, status: "unavailable" } } },
      );
      expect(html).toContain("Outlook did not hand over the attachments");
      expect(actionsOf(html)).toEqual(["Change", "Try again"]);
    }
  });

  test("still finishes a stored upload on a host that cannot read attachments", () => {
    const html = render(UNCONFIRMED, { snapshot: TOO_OLD });
    expect(actionsOf(html)).toEqual(["Finish"]);
    expect(html).not.toContain("Cannot be filed");
  });

  test("can press nothing while the pane catches up with Outlook", () => {
    for (const view of ["card", "line"] as const) {
      const html = render({ type: "idle" }, { isCatchingUp: true, view });
      const buttons = html.match(/<button\b[^>]*>/gu) ?? [];
      expect(buttons.length).toBeGreaterThan(0);
      for (const button of buttons) {
        expect(button).toContain('aria-disabled="true"');
      }
    }
  });

  test("says what the matter list is waiting for or missing", () => {
    const NO_MATCH = "No matter matches";
    const pick = (options: RenderOptions) =>
      render({ type: "idle" }, { matches: [], target: null, ...options });

    const loading = pick({ matters: { type: "loading" } });
    expect(loading).toContain("Loading matters");
    expect(loading).not.toContain(NO_MATCH);

    const none = pick({ matters: { type: "ready", workspaces: [] } });
    expect(none).toContain("No matters yet");
    expect(actionsOf(none)).toEqual(["Create in stella"]);
    expect(none).not.toContain(NO_MATCH);

    const failed = pick({
      matters: { reason: "Access was withdrawn.", type: "failed" },
    });
    expect(failed).toContain("Matters did not load");
    expect(failed).toContain("Access was withdrawn.");
    expect(actionsOf(failed)).toEqual(["Try again"]);
    expect(failed).not.toContain(NO_MATCH);

    expect(pick({ query: "zeta" })).toContain(`${NO_MATCH} “zeta”`);
  });

  test("keeps the current matter marked while another is chosen", () => {
    const html = render({ type: "idle" }, { view: "picker" });
    expect(html.match(/aria-pressed="true"/gu)).toHaveLength(1);
    expect(actionsOf(html).at(0)).toBe("Cancel");
  });

  test("offers to choose a matter once the conversation has the pane", () => {
    const html = render({ type: "idle" }, { target: null, view: "line" });
    expect(html).toContain("No matter chosen");
    expect(actionsOf(html)).toEqual(["Choose"]);
  });

  test("says how many matters the list leaves out", () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      matter(`workspace-${String(index)}`, `Matter no. ${String(index)}.`),
    );
    const html = render(
      { type: "idle" },
      {
        matches: many,
        matters: { type: "ready", workspaces: many },
        target: null,
      },
    );
    const shown = many.filter(({ name }) => html.includes(name)).length;
    expect(shown).toBeGreaterThan(0);
    expect(html).toContain(`Show ${String(many.length - shown)} more`);
  });
});
