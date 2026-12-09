import { registerSavedStateCompat } from "@/api/tests/helpers/saved-state-compat-suite";

// The checks that run once over every saved-state fixture. The fixtures
// themselves are continued by `saved-state-compat-<n>.integration.test.ts`.
registerSavedStateCompat({ file: import.meta.path, shard: "census" });
