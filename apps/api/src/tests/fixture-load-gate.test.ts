import { expect, test } from "bun:test";

import { busyWindow } from "@stll/db-load-gate/indicators";

import {
  loadGateHealthConfig,
  readOnlineIndexConfig,
} from "../env-online-index";
import { configureFixtureLoadGate } from "./fixture-load-gate";

// 06:45 in Prague, inside the default busy window.
const insideDefaultWindow = () => Date.parse("2026-12-16T05:45:00.000Z");

/** What the index gate and the data repairs each answer at that time. */
const answersInside = (environment: Record<string, string | undefined>) =>
  [
    readOnlineIndexConfig(environment).health,
    loadGateHealthConfig(environment),
  ].map((config) => busyWindow({ now: insideDefaultWindow, config }).kind);

test("a fixture's migrations do not read the hour", () => {
  expect(answersInside({})).toEqual(["stop", "stop"]);

  const environment: Record<string, string | undefined> = {
    DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER: "an-inherited-instance",
  };
  configureFixtureLoadGate(environment);

  expect(answersInside(environment)).toEqual(["normal", "normal"]);
  expect(environment).toEqual({
    DB_LOAD_GATE_BUSY_WINDOWS: "[]",
    DB_LOAD_GATE_EBS_SIGNAL: "disabled",
  });
});
