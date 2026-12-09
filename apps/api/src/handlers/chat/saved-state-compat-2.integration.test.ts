import { registerSavedStateCompat } from "@/api/tests/helpers/saved-state-compat-suite";

registerSavedStateCompat({
  file: import.meta.path,
  shard: 2,
});
