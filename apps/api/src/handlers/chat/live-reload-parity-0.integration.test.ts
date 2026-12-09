import { registerLiveReloadParity } from "@/api/tests/helpers/live-reload-parity-suite";

registerLiveReloadParity({
  file: import.meta.path,
  shard: 0,
});
