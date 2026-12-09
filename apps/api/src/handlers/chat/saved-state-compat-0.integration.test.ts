import { registerSavedStateCompatShard } from "@/api/tests/helpers/chat-saved-state-compat-suite";

registerSavedStateCompatShard({
  file: import.meta.path,
  shard: 0,
});
