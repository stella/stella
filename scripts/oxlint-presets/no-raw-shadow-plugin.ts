// @stll/oxlint-plugin's no-raw-shadow plugin, gated by its dated changed-lines
// rollout in scripts/guard-rollouts/no-raw-shadow.json.
import plugin from "@stll/oxlint-plugin/no-raw-shadow";

import { withGuardRollout } from "./with-guard-rollout.ts";

export default withGuardRollout({
  plugin,
  rollout: "no-raw-shadow",
});
