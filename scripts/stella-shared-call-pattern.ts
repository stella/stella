import { regExpEscape } from "@stll/text-normalize";

import { STELLA_SHARED_REPOSITORY } from "./stella-shared-ref";

// Kept out of stella-shared-ref.ts: release workflows run that file from a
// sparse tooling checkout, so it imports only Node built-ins.

/** A call of `stella/.github/<target>` at any full commit SHA. */
export const stellaSharedCallPattern = (target: string) =>
  new RegExp(
    `^${regExpEscape(`${STELLA_SHARED_REPOSITORY}/${target}`)}@[0-9a-f]{40}$`,
    "u",
  );
