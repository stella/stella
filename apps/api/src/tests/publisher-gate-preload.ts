import { afterEach, beforeEach } from "bun:test";

import {
  advancePublisherGateFixtureGeneration,
  markPublisherGateTestRunner,
} from "@stll/case-law-adapters/publisher-gate-fixture-state";
import { registerPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";

// This preload belongs only to bun test commands, never environment setup for
// generators. It does not resolve runtime mode or import the adapter graph.
markPublisherGateTestRunner();
// Test requests are stubs. A file whose subject is pacing registers the shared
// gate itself.
registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);
beforeEach(advancePublisherGateFixtureGeneration);
afterEach(advancePublisherGateFixtureGeneration);
