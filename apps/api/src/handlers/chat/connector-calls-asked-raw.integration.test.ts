import { CHAT_SEND_MODE } from "@stll/anonymize-chat";

import { registerKeptConnectorCalls } from "@/api/tests/helpers/kept-connector-calls-suite";

registerKeptConnectorCalls(import.meta.path, CHAT_SEND_MODE.rawOverride);
