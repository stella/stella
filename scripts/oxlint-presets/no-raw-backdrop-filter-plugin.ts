// @stll/oxlint-plugin's no-raw-backdrop-filter plugin, gated by its dated
// changed-lines rollout in scripts/guard-rollouts/no-raw-backdrop-filter.json.
import plugin from "@stll/oxlint-plugin/no-raw-backdrop-filter";

import { withGuardRollout } from "./with-guard-rollout.ts";

export default withGuardRollout({
  plugin,
  rollout: "no-raw-backdrop-filter",
});
