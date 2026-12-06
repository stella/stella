import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { registerRecordedConversationSuite } from "@/api/tests/helpers/recorded-conversations";

const testState = createTestState({ file: import.meta.path, config: env });

registerRecordedConversationSuite("lifecycle", testState);
