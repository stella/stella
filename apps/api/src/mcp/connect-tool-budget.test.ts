import { describe, expect, test } from "bun:test";

import {
  CONNECT_WEIGHT_ESTIMATOR,
  connectToolWeights,
  measureConnectTool,
} from "@/api/mcp/connect-tool-weights";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import { SURFACE_EXCEPTIONS } from "@/api/mcp/surface-vocabulary";

import committedWeights from "../../mcp-connect-tool-weights.json" with { type: "json" };

// Full contact writes expose their shared validation and nested input readers,
// the template list takes a limit and cursor like every other list, and the
// reader annotation list says how it reports passages it can no longer place,
// and the audit log takes a performer filter. The case-law results app pages
// a country's courts through list_case_law_courts (844 characters). A
// citation read offers a compact detail and a passage filter (499 characters).
// The two public-law searches say they can answer "still running" and take its
// continuation_token (492 characters). search_case_law says how it reports a
// phrasing that ran out of time (67).
// Regulator guidance adds search_guidance and read_guidance (3,268 characters
// together); naming the tax and administrative authorities it covers adds 128.
// Statute provision reads say they return governingText and its truncation
// flag, and that an annex reads by its number (241 characters).
// search_case_law says strict needs every word but not adjacency, which
// holds on every serving generation (37).
// Research website notes add read_site_notes and save_site_notes (3,701
// characters together) for coding agents that browse on the member's
// computer. reformat_into_template adds 1,466 characters for applying an
// organisation template's house style to a stored document; its choice for
// a document with tracked changes (keep, accept or reject) adds 353; asking
// and answering its paragraph-role questions adds 727.
// list_invoices filters by document type (122 characters).
// read_case_law_decision says a paragraph is cited by its #par=N link, the
// court's own number, never by position (70).
// Polish registry checks describe KRS full details, VAT registration and date
// selection, and the national sanctions coverage boundary (712 characters).
// lookup_court_proceeding describes two Czech registry inputs (1,827 characters).
// The one-release FileDelivery transition lists separate read-only comparison
// and reformat tools while retaining the authorized legacy write contracts;
// with its new inputs and migration descriptions it adds 7,802 characters.
// lookup_business_registry adds the Czech energy licence register with
// holder and facility filters (1,351 characters, 6 of them its
// configure_template_fields option).
// The ceilings are `connectBudgetCeilings` in surface-vocabulary.json: each
// equals the measurement, and the surface file's base comparison lets it
// only fall, so a shrinking tool lowers it in the same change.
const {
  totalConnectCharacters: TOTAL_CONNECT_CHAR_CEILING,
  perToolConnectCharacters: PER_TOOL_CONNECT_CHAR_CEILING,
} = SURFACE_EXCEPTIONS.connectBudgetCeilings;

describe("MCP connect-time tool budget", () => {
  const current = connectToolWeights(DEFAULT_MCP_TOOL_DEFINITIONS);

  test("committed per-tool weights match the registry", () => {
    expect(committedWeights).toEqual(current);
  });

  test("the registry's total and largest tool equal their ceilings", () => {
    const largest = Math.max(...current.tools.map((tool) => tool.totalChars));
    expect(
      current.totals.characters,
      `Connect-time definitions use ${String(current.totals.characters)} characters; the ceiling is ${String(TOTAL_CONNECT_CHAR_CEILING)}. A smaller surface lowers connectBudgetCeilings.totalConnectCharacters to it; a larger one is shortened instead.`,
    ).toBe(TOTAL_CONNECT_CHAR_CEILING);
    expect(
      largest,
      `The largest tool uses ${String(largest)} connect-time characters; the ceiling is ${String(PER_TOOL_CONNECT_CHAR_CEILING)}. A smaller one lowers connectBudgetCeilings.perToolConnectCharacters to it; a larger one is shortened instead.`,
    ).toBe(PER_TOOL_CONNECT_CHAR_CEILING);
  });

  test("the estimator counts prose and schema JSON at their own rates", () => {
    expect(
      measureConnectTool({
        name: "abc",
        description: "defghi",
        inputSchema: { a: 1 },
      }),
    ).toEqual({
      name: "abc",
      nameChars: 3,
      descriptionChars: 6,
      inputSchemaChars: 7,
      totalChars: 16,
      // ceil(9 / 3 + 7 / 2.4) = ceil(5.916...)
      estimatedTokens: 6,
    });
    expect(CONNECT_WEIGHT_ESTIMATOR.proseCharactersPerToken).toBe(3);
  });
});
