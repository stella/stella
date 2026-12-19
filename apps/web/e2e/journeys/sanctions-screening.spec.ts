import { type APIRequestContext, expect } from "@playwright/test";
import { panic } from "better-result";
import { createReadStream } from "node:fs";
import path from "node:path";

import { JOURNEY_PREREQUISITE } from "@stll/api-contract/journey-prerequisites";
import { parseEuList } from "@stll/sanctions";

import { E2E_API_ORIGIN } from "../helpers/api";
import type { JourneyReadiness } from "../helpers/journey-prerequisites";
import {
  establishDeployedJourneyPrerequisites,
  JOURNEY_PREREQUISITE_TIMEOUT_MS,
} from "../helpers/journey-prerequisites";
import {
  checkScreening,
  confirmEuFeedFailure,
} from "../helpers/sanctions-screening";
import { test } from "../helpers/storm-watch-fixture";
import { JOURNEY_TAG } from "../playwright.journeys.config";

const EU_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../../packages/sanctions/src/fixtures/eu.xml",
);
const SCREENING_TIMEOUT_MS = 120_000;
const SCREENING_POLL_MS = 5000;
/** Reading the fixture and the requests around the two waits. */
const JOURNEY_MARGIN_MS = 60_000;

const readFixtureOrganisation = async () => {
  const parsed = await parseEuList(createReadStream(EU_FIXTURE));
  const entry = parsed
    .unwrap()
    .entries.find(({ entityType }) => entityType === "organisation");
  const name = entry?.names.at(0)?.name;
  if (entry === undefined || name === undefined) {
    return panic("The EU sanctions fixture lists no named organisation");
  }
  return { name, source: entry.source };
};

type ScreenOptions = {
  name: string;
  request: APIRequestContext;
  source: string;
  readiness: JourneyReadiness;
};

const screen = async ({ name, request, source, readiness }: ScreenOptions) => {
  const response = await request.post(`${E2E_API_ORIGIN}/v1/sanctions/search`, {
    data: { subject: { type: "organization", name } },
    failOnStatusCode: false,
    timeout: 15_000,
  });
  if (response.status() === 503) {
    return "busy";
  }
  expect(response.ok(), await response.text()).toBe(true);
  return checkScreening({ response: await response.json(), source, readiness });
};

test(
  "deployed sanctions screening uses a verified EU list or reports it stale",
  { tag: JOURNEY_TAG.deployed },
  async ({ request }) => {
    // timeout: the refresh job brought forward runs first, then the screening poll.
    test.setTimeout(
      JOURNEY_PREREQUISITE_TIMEOUT_MS +
        SCREENING_TIMEOUT_MS +
        JOURNEY_MARGIN_MS,
    );
    // A list older than its freshness window is stale until the refresh job
    // runs; staging may have been off for longer than that window.
    const readiness = await establishDeployedJourneyPrerequisites(
      JOURNEY_PREREQUISITE.sanctionsScreening,
    );
    if (readiness.state === "eu-fetch-failed") {
      const status = await confirmEuFeedFailure();
      const description = `EU feed returned HTTP ${status}. Last verified ${readiness.verifiedAt}. Checking stale-list handling and a current list.`;
      test.info().annotations.push({ type: "warning", description });
      process.stdout.write(`::warning::${description}\n`);
    }
    // The deployed edition may differ from the checked-in name fixture.
    // Controlled edition fixtures cover matching in the API database suite.
    const { name, source } = await readFixtureOrganisation();

    await expect
      .poll(async () => await screen({ name, request, source, readiness }), {
        intervals: [SCREENING_POLL_MS],
        timeout: SCREENING_TIMEOUT_MS,
      })
      .toBe("verified");
  },
);
