import { scanHistoricalIsirAttachmentRaw } from "@/api/handlers/case-law/ingestion/cz-isir-attachment-raw-scan";
import {
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import { readWithdrawnDecisionIds } from "@/api/lib/case-law/withdrawn-copy-read";
import { refreshS3 } from "@/api/lib/s3";
import { brandPersistedCaseLawSourceId } from "@/api/lib/safe-id-boundaries";
import {
  flagUuid,
  readApplyFlag,
  readStatedFlag,
  rejectUnknownFlags,
} from "@/api/scripts/repair-flags";

const USAGE = `Usage: bun run src/scripts/case-law-isir-attachment-raw.ts --host-source <uuid> [--apply [--restart]]

  Inspect one page of stored objects under an eligible independent source.
  --apply records ownership and advances the stored cursor; repeat until complete.
  --restart begins a new pass over a completed host scan. Continue it with --apply.
  Run apply after attachment writers have been upgraded and their old raw write windows settled.`;

rejectUnknownFlags({ known: ["host-source", "restart"], usage: USAGE });
const hostSource = flagUuid({ name: "host-source", usage: USAGE });
if (hostSource === undefined) {
  console.error(USAGE);
  process.exit(1);
}
const apply = readApplyFlag(USAGE);
const restart = readStatedFlag("restart", USAGE);
let mode: "plan" | "apply" | "restart" = apply ? "apply" : "plan";
if (restart) {
  if (!apply) {
    console.error("--restart requires --apply.");
    process.exit(1);
  }
  mode = "restart";
}
const { ingestionDb } = apply
  ? await enterCaseLawMaintenanceLane()
  : await openCaseLawReadOnlySession({ reads: "interactive" });
await refreshS3();

const result = await scanHistoricalIsirAttachmentRaw({
  scopedDb: ingestionDb,
  hostSourceId: brandPersistedCaseLawSourceId(hostSource),
  mode,
  signal: new AbortController().signal,
  readWithdrawnHostIds: readWithdrawnDecisionIds,
});
console.log(JSON.stringify(result));
process.exit(
  result.type === "stalled" ||
    result.type === "ineligible" ||
    result.type === "restart-unavailable" ||
    (result.type === "complete" && result.unresolved > 0)
    ? 1
    : 0,
);
