import { describe, expect, test } from "bun:test";

import { reserveReferencesPath } from "@/routes/knowledge/-components/skill-resource-path.logic";

describe("reserveReferencesPath", () => {
  test("places a new file under references/", () => {
    const result = reserveReferencesPath("notes.md", new Set());
    expect(result).toEqual({ type: "ok", path: "references/notes.md" });
  });

  test("keeps Czech names and resolves collisions in the destination folder", () => {
    const folder = "references/metody";
    expect(
      reserveReferencesPath(
        "příloha.md",
        new Set(["references/metody/příloha.md"]),
        folder,
      ),
    ).toEqual({ type: "ok", path: "references/metody/příloha-2.md" });
  });

  test("suffixes against paths already present", () => {
    const taken = new Set(["references/notes.md"]);
    const result = reserveReferencesPath("notes.md", taken);
    expect(result).toEqual({ type: "ok", path: "references/notes-2.md" });
  });

  test("two identical names in one drop resolve to distinct paths", () => {
    const taken = new Set<string>();
    const first = reserveReferencesPath("report.md", taken);
    const second = reserveReferencesPath("report.md", taken);
    const third = reserveReferencesPath("report.md", taken);
    expect(first).toEqual({ type: "ok", path: "references/report.md" });
    expect(second).toEqual({ type: "ok", path: "references/report-2.md" });
    expect(third).toEqual({ type: "ok", path: "references/report-3.md" });
  });

  test("reserves each assigned path into the shared set", () => {
    const taken = new Set<string>();
    reserveReferencesPath("a.md", taken);
    reserveReferencesPath("a.md", taken);
    expect(taken).toEqual(new Set(["references/a.md", "references/a-2.md"]));
  });

  test("binary uploads retain the format of the stored original", () => {
    expect(reserveReferencesPath("Brief.DOCX", new Set())).toEqual({
      type: "ok",
      path: "references/brief.docx",
    });
    expect(reserveReferencesPath("scan.pdf", new Set())).toEqual({
      type: "ok",
      path: "references/scan.pdf",
    });
  });

  test("collision resolution preserves the extension on the suffix", () => {
    const taken = new Set(["references/data.json"]);
    expect(reserveReferencesPath("data.json", taken)).toEqual({
      type: "ok",
      path: "references/data-2.json",
    });
  });

  test("sanitizes disallowed characters", () => {
    expect(reserveReferencesPath("My Notes (draft).md", new Set())).toEqual({
      type: "ok",
      path: "references/my-notes--draft-.md",
    });
  });

  test("rejects a name that cannot start with an allowed character", () => {
    expect(reserveReferencesPath("---", new Set())).toEqual({
      type: "invalid",
    });
  });
});
