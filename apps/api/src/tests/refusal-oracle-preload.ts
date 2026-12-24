import { afterAll } from "bun:test";

import {
  installRefusalOracle,
  reportRefusalTallies,
} from "./helpers/refusal-oracle";

// Before any handler module loads: a handler is watched from its definition.
installRefusalOracle();
afterAll(reportRefusalTallies);
