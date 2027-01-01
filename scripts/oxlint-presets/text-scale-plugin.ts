// @stll/oxlint-plugin's text-scale plugin, gated by its dated changed-lines
// rollout in scripts/guard-rollouts/text-scale.json.
import plugin from "@stll/oxlint-plugin/text-scale";

import { withGuardRollout } from "./with-guard-rollout.ts";

export default withGuardRollout({
  plugin,
  rollout: "text-scale",
});
