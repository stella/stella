import { describe, expect, test } from "bun:test";

import { renderReportExportStatusEmail } from "@/api/lib/email/email";

describe("report export status email", () => {
  test("renders only generic status copy and an application link", () => {
    const rendered = (["completed", "failed"] as const).map((status) =>
      renderReportExportStatusEmail({
        appUrl: "https://stella.example/workspaces",
        details: null,
        lang: "en",
        status,
      }),
    );

    for (const email of rendered) {
      expect(email.html).toContain("https://stella.example/workspaces");
      expect(email.text).toContain("This email contains no report content");
      expect(email.html).not.toContain("result_s3_key");
      expect(email.html).not.toContain("template_ref");
      expect(email.html).not.toContain("requested_by");
    }
  });
});
