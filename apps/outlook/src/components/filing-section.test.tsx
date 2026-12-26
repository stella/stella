import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { toSafeId } from "@stll/api-contract/safe-id";

import { FilingSection } from "@/components/filing-section";
import type { FileEmailState } from "@/hooks/use-file-email";
import type { WorkspacesState } from "@/hooks/use-workspaces";
import { translator } from "@/i18n";
import type { MessageFileSupport, WorkspaceSummary } from "@/types";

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

const FILEABLE: MessageFileSupport = { source: "mailbox", status: "available" };

const MATTERS = [FILED_TO, SUGGESTED];

type RenderOptions = {
  fileSupport?: MessageFileSupport;
  matches?: WorkspaceSummary[];
  matters?: WorkspacesState;
  query?: string;
  target?: WorkspaceSummary | null;
};

const render = (
  saveState: FileEmailState,
  {
    fileSupport = FILEABLE,
    matches = MATTERS,
    matters = { type: "ready", workspaces: MATTERS },
    query = "",
    target = SUGGESTED,
  }: RenderOptions = {},
) =>
  renderToStaticMarkup(
    <FilingSection
      fileSupport={fileSupport}
      matches={matches}
      matters={matters}
      onChoose={() => undefined}
      onFile={() => undefined}
      onQueryChange={() => undefined}
      onReloadMatters={() => undefined}
      query={query}
      saveState={saveState}
      t={translator}
      target={target}
      targetIsSuggestion
    />,
  );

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
  test("names the matter the email was filed to, not the current suggestion", () => {
    const html = render(complete([]));
    expect(html).toContain(FILED_TO.name);
    expect(html).not.toContain(SUGGESTED.name);
    expect(html).toContain("Filed with its attachments");
  });

  test("names attachments only for an email that has them", () => {
    const html = render(complete([], 0));
    expect(html).toContain("Filed");
    expect(html).not.toContain("attachments");
  });

  test("does not claim attachments it left out were filed", () => {
    const html = render(complete(["logo.png"]));
    expect(html).toContain("Filed without some of its attachments");
    expect(html).not.toContain("Filed with its attachments");
    expect(html).toContain("logo.png");
  });

  test("keeps an unconfirmed upload on its own matter", () => {
    const html = render({
      message: "Not confirmed yet.",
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
    });
    expect(html).toContain(FILED_TO.name);
    expect(html).not.toContain(SUGGESTED.name);
    expect(html).toContain("Finish saving");
    expect(html).toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>(?:<span[^>]*>)?Change</u,
    );
  });

  test("keeps the matter in view while its finalize is retried", () => {
    const html = render({ type: "finalizing", workspace: FILED_TO });
    expect(html).toContain(FILED_TO.name);
    expect(html).not.toContain(SUGGESTED.name);
    expect(html).toContain("Finish saving");
  });

  test("offers the suggested matter when nothing is pending", () => {
    const html = render({ type: "idle" });
    expect(html).toContain(SUGGESTED.name);
    expect(html).toContain("File email");
    expect(html).not.toContain("Cannot save this email here");
  });

  test("says why an older Outlook cannot file the email and disables filing", () => {
    const html = render(
      { type: "idle" },
      {
        fileSupport: {
          reason: "requirement-unsupported",
          status: "unavailable",
        },
      },
    );
    expect(html).toContain("Cannot save this email here");
    expect(html).toContain("Upload the email to the matter in stella instead");
    expect(html).toMatch(
      /<button[^>]*aria-disabled="true"[^>]*>(?:<span[^>]*>)?File email</u,
    );
  });

  test("asks to retry when Outlook failed to provide the attachments", () => {
    for (const reason of ["api-unavailable", "read-failed"] as const) {
      const html = render(
        { type: "idle" },
        { fileSupport: { reason, status: "unavailable" } },
      );
      expect(html).toContain("Reopen the add-in and try again");
    }
  });

  test("still finishes a stored upload on a host that cannot read attachments", () => {
    const html = render(
      { type: "finalizing", workspace: FILED_TO },
      {
        fileSupport: {
          reason: "requirement-unsupported",
          status: "unavailable",
        },
      },
    );
    expect(html).toContain("Finish saving");
    expect(html).not.toContain("Cannot save this email here");
  });

  test("says what the matter list is waiting for or missing", () => {
    const NO_MATCH = "No matters matched";
    const pick = (options: RenderOptions) =>
      render({ type: "idle" }, { matches: [], target: null, ...options });

    const loading = pick({ matters: { type: "loading" } });
    expect(loading).toContain("Loading matters");
    expect(loading).not.toContain(NO_MATCH);

    const none = pick({ matters: { type: "ready", workspaces: [] } });
    expect(none).toContain("no active matters");
    expect(none).not.toContain(NO_MATCH);

    const failed = pick({
      matters: { reason: "Access was withdrawn.", type: "failed" },
    });
    expect(failed).toContain("Could not load matters");
    expect(failed).toContain("Access was withdrawn.");
    expect(failed).toContain("Try again");
    expect(failed).not.toContain(NO_MATCH);

    expect(pick({ query: "zeta" })).toContain(NO_MATCH);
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
