/**
 * Register a provision extraction revision and advance a jurisdiction to it.
 *
 *   # what the advance would change (the default; writes nothing)
 *   bun run src/scripts/advance-provision-extraction-revision.ts \
 *     --jurisdiction CZE --revision 7 --min-current 6 \
 *     --engine-input-digest <hex> --profile-digest <hex> --projection-revision 1
 *
 *   # register the tuple and advance, in one transaction
 *   bun run src/scripts/advance-provision-extraction-revision.ts ... --apply
 *
 * Not a scheduled job: a deliberate operation under an operator who reads
 * the plan first.
 */
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import {
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import {
  parseProvisionRevisionAdvanceArguments,
  runProvisionRevisionAdvance,
} from "@/api/lib/case-law/provision-revision-advance";

await runScriptWithErrorOutput(async () => {
  const parsed = parseProvisionRevisionAdvanceArguments(Bun.argv.slice(2));
  if (parsed.isErr()) {
    throw parsed.error;
  }
  const command = parsed.value;
  // A dry run only reads, so it takes no lane; an advance writes and
  // serializes with every other maintenance pass.
  const { rootDb } = command.apply
    ? await enterCaseLawMaintenanceLane()
    : await openCaseLawReadOnlySession({ reads: "interactive" });
  const advanced = await runProvisionRevisionAdvance(command, {
    db: rootDb,
    write: (line) => {
      console.log(line);
    },
  });
  if (advanced.isErr()) {
    throw advanced.error;
  }
  process.exit(0);
});
