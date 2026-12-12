import { describe, expect, test } from "bun:test";

import { XLSX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { resolveOfficeEvidenceFormat } from "@/api/lib/files/office-evidence";
import { OFFICE_EVIDENCE_FORMAT } from "@/api/lib/files/office-evidence-domain";

describe("Office evidence format resolution", () => {
  test("normalizes MIME casing and parameters", () => {
    expect(
      resolveOfficeEvidenceFormat(
        ` ${XLSX_MIME_TYPE.toUpperCase()}; charset=binary`,
      ),
    ).toBe(OFFICE_EVIDENCE_FORMAT.xlsx);
  });
});
