import { createArchiveContentScanner } from "@/api/lib/file-scan/archive";
import { attachedTemplateScanner } from "@/api/lib/file-scan/attached-template";
import { createPdfObjectScanner } from "@/api/lib/file-scan/pdf-objects";
import {
  composeScanners,
  createZipBombGuard,
} from "@/api/lib/file-scan/scanner";
import type { Match } from "@/api/lib/file-scan/scanner";
import {
  signatureScanner,
  signatureWindowedRules,
} from "@/api/lib/file-scan/signatures";
import type { ScanFinding, ScanVerdict } from "@/api/lib/file-scan/types";

const MAX_ZIP_ENTRIES = 1000;
const MAX_INFLATED_BYTES = 500 * 1024 * 1024;
const MAX_INSPECTION_BUFFER_BYTES = 8 * 1024 * 1024;

export const zipBombGuard = createZipBombGuard({
  maxEntries: MAX_ZIP_ENTRIES,
  maxTotalUncompressedBytes: MAX_INFLATED_BYTES,
  maxCompressionRatio: 1000,
});

// The guard above bounds how much an archive may inflate to; this budget
// bounds what inspecting it may hold and take. The time budget stays well
// inside the upload finalize claim (FINALIZE_CLAIM_TIMEOUT_MS).
const archiveContentScanner = createArchiveContentScanner({
  rules: signatureWindowedRules,
  budget: {
    windowBytes: 1024 * 1024,
    maxEvidenceBytes: MAX_INSPECTION_BUFFER_BYTES,
    maxNestedEntryBytes: MAX_INSPECTION_BUFFER_BYTES,
    maxTotalInflatedBytes: MAX_INFLATED_BYTES,
    timeBudgetMs: 30_000,
  },
  guard: zipBombGuard,
});

const pdfObjectScanner = createPdfObjectScanner({
  maxTotalInflatedBytes: MAX_INFLATED_BYTES,
  maxStreamInflatedBytes: MAX_INSPECTION_BUFFER_BYTES,
  timeBudgetMs: 30_000,
});

export const scanner = composeScanners(
  zipBombGuard,
  attachedTemplateScanner,
  signatureScanner,
  pdfObjectScanner,
  archiveContentScanner,
);

const MATCH_SEVERITY_TO_VERDICT: Record<
  NonNullable<Match["severity"]>,
  ScanVerdict
> = {
  info: "pass",
  low: "pass",
  medium: "warn",
  high: "warn",
  critical: "reject",
  suspicious: "warn",
  malicious: "reject",
};

export const mapMatchFinding = (m: Match): ScanFinding => ({
  rule: m.rule,
  severity: m.severity ? MATCH_SEVERITY_TO_VERDICT[m.severity] : "warn",
  message:
    typeof m.meta?.["description"] === "string"
      ? m.meta["description"]
      : m.rule,
  ...(m.failure === undefined ? {} : { failure: m.failure }),
});
