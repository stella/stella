import { verifyDocumentSave } from "../agent/document-save.flow";
import { test } from "../helpers/test";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const journeys = [
  ["handoff", "editing across the panel and full view creates one version"],
  ["switchFile", "opening a second file saves edits to the first"],
  [
    "checkpoints",
    "multiple autosaves and a final edit create one complete version",
  ],
  [
    "lostAutosave",
    "typing on after an autosave reply is lost keeps every character",
  ],
  ["lostFinish", "a finish whose reply is lost still saves one version"],
  ["pageExit", "leaving the page publishes the acknowledged draft once"],
  ["resume", "reopening after interruption resumes the autosaved draft"],
  ["unchanged", "leaving an unchanged document creates no version"],
] as const;

for (const [surface, title] of journeys) {
  test(
    title,
    { tag: CORE_WORKFLOW[surface] },
    async ({ page, request, browserErrors }, testInfo) => {
      const workspace = await createTestWorkspace(
        request,
        "document-lifecycle",
      );
      try {
        if (surface === "resume") {
          const interrupted = await page.context().newPage();
          const detach = browserErrors.trackPage(interrupted);
          try {
            await verifyDocumentSave({
              page,
              request,
              workspace,
              surface,
              interrupted,
            });
          } finally {
            detach();
            await interrupted.close();
          }
        } else {
          await verifyDocumentSave({ page, request, workspace, surface });
        }
      } finally {
        await deleteTestWorkspace(request, workspace.id, {
          leave: { page, testInfo },
        });
      }
    },
  );
}
