import { afterEach, expect, mock, spyOn, test } from "bun:test";

import { stellaToast } from "@stll/ui/toast";

import { memberTemplatesActions } from "@/features/knowledge/member/member-templates";
import { getAnalytics } from "@/lib/analytics/provider";
import { resetUserErrorReportDedupeForTests } from "@/lib/errors/user-toast";
import * as isolatedWindow from "@/lib/open-isolated-window";

const download = {
  templateId: "0199a3c4-5b6d-7e8f-9a0b-000000009005",
  fallback: "Download failed",
};

afterEach(() => {
  resetUserErrorReportDedupeForTests();
  mock.restore();
});

test("a failed template source read reports the API failure and does not open a window", async () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  const toast = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
  const open = spyOn(isolatedWindow, "openIsolatedWindow").mockImplementation(
    () => undefined,
  );
  spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json(
      { code: "unavailable", message: "Unavailable" },
      { status: 503 },
    ),
  );

  await memberTemplatesActions.downloadTemplateSource(download);

  expect(open).not.toHaveBeenCalled();
  expect(toast.mock.calls.at(0)?.[0]).toMatchObject({ type: "error" });
  expect(capture).toHaveBeenCalledWith(
    expect.objectContaining({ status: 503 }),
    expect.objectContaining({
      context: expect.objectContaining({
        type: "user-visible",
        feature: "template-source-download",
      }),
    }),
  );
});

test("a successful template source read opens the returned download URL", async () => {
  const open = spyOn(isolatedWindow, "openIsolatedWindow").mockImplementation(
    () => undefined,
  );
  const downloadUrl = "https://example.test/source.docx";
  spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ download: { downloadUrl } }),
  );

  await memberTemplatesActions.downloadTemplateSource(download);

  expect(open).toHaveBeenCalledWith(downloadUrl);
});
