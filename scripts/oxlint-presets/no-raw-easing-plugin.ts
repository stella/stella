// @stll/oxlint-plugin's no-raw-easing plugin, gated by its dated changed-lines
// rollout in scripts/guard-rollouts/no-raw-easing.json.
import plugin from "@stll/oxlint-plugin/no-raw-easing";

import { withGuardRollout } from "./with-guard-rollout.ts";

export default withGuardRollout({
  plugin,
  rollout: "no-raw-easing",
});
