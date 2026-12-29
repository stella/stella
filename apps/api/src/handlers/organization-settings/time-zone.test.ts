import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { timePeriodRefusal } from "@stll/api-contract/time-entry-date";
import { COUNTRY_CODES } from "@stll/country-codes";
import { parseTimeZoneId, Temporal, todayFor } from "@stll/time";
import type { TimeZoneId } from "@stll/time";

import type { SafeDb } from "@/api/db/safe-db";
import type { PracticeJurisdiction } from "@/api/db/schema";
import { projectOrganizationSettingsRow } from "@/api/handlers/organization-settings/get";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { createFeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import type { MemberRole } from "@/api/lib/member-roles";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import zones from "@/api/lib/primary-zones.gen.json" with { type: "json" };
import { RESEARCH_ADMIN_TOOL_SET } from "@/api/mcp/research-admin-tools";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import type { McpToolResponse } from "@/api/mcp/tool-types";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import { serializeToolResult, wordToolResponse } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  mcpToolHandler,
  type McpToolSetInput,
} from "@/api/tests/helpers/mcp-tool-args";
import {
  scopedDbDouble,
  transactionDouble,
} from "@/api/tests/helpers/test-transaction";

import { settingsSelectFixture } from "./settings-select.fixture";
import updateOrganizationSettings, {
  updateOrganizationSettingsHandler,
} from "./update";

const organizationId = toSafeId<"organization">("org_test");

type StoredSettings = {
  timeLockedThroughMonth?: string;
  timeZone: string | null;
  practiceJurisdictions: PracticeJurisdiction[];
};

type Capture = {
  safeDb: SafeDb;
  writes: () => Record<string, unknown>[];
  /** Updates outside the settings upsert: usage counts marked due. */
  usageMarks: () => number;
};

/**
 * A database whose settings row is `stored`; it records every upsert's value
 * and conflict-update set so both surfaces can be compared write for write.
 */
const capturingDb = (stored: StoredSettings): Capture => {
  const writes: Record<string, unknown>[] = [];
  let usageMarks = 0;
  const rows = [stored];
  const tx = transactionDouble({
    update: () => ({
      set: () => ({
        where: async () => {
          usageMarks += 1;
        },
      }),
    }),
    select: settingsSelectFixture(() =>
      rows.map((row) => ({ organizationId, ...row })),
    ),
    insert: () => ({
      values: () => ({
        onConflictDoNothing: async () => {},
        onConflictDoUpdate: async ({
          set,
        }: {
          set: Record<string, unknown>;
        }) => {
          const { updatedAt: _updatedAt, ...rest } = set;
          writes.push(rest);
        },
      }),
    }),
  });
  return {
    safeDb: async (operation) => Result.ok(await operation(tx)),
    writes: () => writes,
    usageMarks: () => usageMarks,
  };
};

const NO_ZONE: StoredSettings = { timeZone: null, practiceJurisdictions: [] };

const updateOverRest = async ({
  body,
  stored = NO_ZONE,
  now,
}: {
  body: Parameters<typeof updateOrganizationSettingsHandler>[0]["body"];
  stored?: StoredSettings;
  now?: Temporal.Instant;
}) => {
  const db = capturingDb(stored);
  const audits: Parameters<AuditRecorder>[1][] = [];
  const result = await Result.gen(() =>
    updateOrganizationSettingsHandler({
      body,
      organizationId,
      recordAuditEvent: async (_tx, event) => {
        audits.push(event);
      },
      safeDb: db.safeDb,
      ...(now === undefined ? {} : { now }),
    }),
  );
  return { result, writes: db.writes(), usageMarks: db.usageMarks(), audits };
};

const mcpContext = (
  memberRole: MemberRole,
  safeDb: SafeDb,
  audits: Parameters<AuditRecorder>[1][],
): AuthorizedMcpRequestContext =>
  authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole,
    organizationId,
    recordAuditEvent: async (_tx, event) => {
      audits.push(event);
    },
    safeDb,
    scopedDb: scopedDbDouble(() => {
      throw new Error("update_organization_settings reads through safeDb");
    }),
    userId: toSafeId<"user">("user_1"),
    userEmail: "admin@example.test",
  });

const toolPayload = (response: McpToolResponse) => {
  const worded = wordToolResponse(response, {});
  if (isMcpEgressPlan(worded)) {
    throw new Error("expected a CallToolResult");
  }
  const serialized = serializeToolResult(worded);
  const first = serialized.content.at(0);
  const text = first !== undefined && "text" in first ? first.text : "";
  return {
    isError: serialized.isError === true,
    text,
    payload: serialized.isError === true ? null : JSON.parse(text),
  };
};

const updateOverMcp = async ({
  args,
  memberRole = "owner",
  stored = NO_ZONE,
}: {
  args: McpToolSetInput<
    typeof RESEARCH_ADMIN_TOOL_SET,
    "update_organization_settings"
  >;
  memberRole?: MemberRole;
  stored?: StoredSettings;
}) => {
  const db = capturingDb(stored);
  const audits: Parameters<AuditRecorder>[1][] = [];
  const response = await mcpToolHandler(
    RESEARCH_ADMIN_TOOL_SET,
    "update_organization_settings",
  )({
    args,
    context: mcpContext(memberRole, db.safeDb, audits),
  });
  return { ...toolPayload(response), writes: db.writes(), audits };
};

describe("organization time zone setting", () => {
  test("stores the tz database's spelling and audits the change", async () => {
    const { result, writes, usageMarks, audits } = await updateOverRest({
      body: { timeZone: " europe/prague " },
    });

    const echoed: Record<string, unknown> = result.unwrap();
    expect(echoed).toEqual({ timeZone: "Europe/Prague" });
    expect(writes).toEqual([{ timeZone: "Europe/Prague" }]);
    // The zone decides every usage count's window: they are marked due.
    expect(usageMarks).toBe(1);
    expect(audits).toMatchObject([
      { changes: { timeZone: { old: null, new: "Europe/Prague" } } },
    ]);
  });

  test("null hands the zone back to the jurisdiction default", async () => {
    const { result, writes } = await updateOverRest({
      body: { timeZone: null },
      stored: { timeZone: "Asia/Tokyo", practiceJurisdictions: [] },
    });

    const echoed: Record<string, unknown> = result.unwrap();
    expect(echoed).toEqual({ timeZone: null });
    expect(writes).toEqual([{ timeZone: null }]);
  });

  test("refuses unknown zones and fixed offsets before the database", async () => {
    for (const timeZone of ["Mars/Olympus_Mons", "+01:00", "CET+1"]) {
      const result = await Result.gen(() =>
        updateOrganizationSettingsHandler({
          body: { timeZone },
          organizationId,
          recordAuditEvent: async () => {},
          safeDb: async () => {
            throw new Error("An invalid zone reached the database");
          },
        }),
      );
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error).toMatchObject({
          status: 400,
          code: "invalid_time_zone",
        });
      }
    }
  });

  test("judges a lock month on the organization's day", async () => {
    // 22:30 UTC on 30 September is already 1 October in Prague.
    const now = Temporal.Instant.from("2026-09-30T22:30:00Z");
    const lock = { timeLockedThroughMonth: "2026-09-30" };

    const inUtc = await updateOverRest({ body: lock, now });
    expect(inUtc.result).toMatchObject({
      error: { status: 400, code: "invalid_time_locked_month" },
    });

    const czechByDefault = await updateOverRest({
      body: lock,
      now,
      stored: {
        timeZone: null,
        practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
      },
    });
    expect(Result.isOk(czechByDefault.result)).toBe(true);

    const zoneInSameRequest = await updateOverRest({
      body: { ...lock, timeZone: "Europe/Prague" },
      now,
    });
    expect(Result.isOk(zoneInSameRequest.result)).toBe(true);
  });
});

describe("organization time zone REST/MCP/CLI parity", () => {
  test("both surfaces write, audit and echo the same zone", async () => {
    const stored = { timeZone: "Asia/Tokyo", practiceJurisdictions: [] };
    for (const timeZone of ["america/new_york", null]) {
      const rest = await updateOverRest({ body: { timeZone }, stored });
      const mcp = await updateOverMcp({
        args: { time_zone: timeZone },
        stored,
      });

      expect(mcp.isError).toBe(false);
      expect(rest.writes).toHaveLength(1);
      expect(mcp.payload).toEqual(rest.result.unwrap());
      expect(mcp.writes).toEqual(rest.writes);
      expect(mcp.audits).toEqual(rest.audits);
    }
  });

  test("both surfaces refuse the same zone with the same code", async () => {
    const rest = await updateOverRest({ body: { timeZone: "+02:00" } });
    const mcp = await updateOverMcp({ args: { time_zone: "+02:00" } });

    expect(rest.result).toMatchObject({
      error: { code: "invalid_time_zone" },
    });
    expect(mcp.isError).toBe(true);
    expect(mcp.text).toContain("timeZone must be an IANA");
    expect(mcp.writes).toEqual([]);
  });

  test("the MCP input and the REST body accept the same values", async () => {
    expect(
      DEFAULT_MCP_TOOL_DEFINITIONS.find(
        (tool) => tool.name === "update_organization_settings",
      )?.inputSchema.properties,
    ).toHaveProperty("time_zone");

    const long = `Europe/${"x".repeat(60)}`;
    for (const value of ["Europe/Prague", null, "", long]) {
      const restAccepts = v.is(updateOrganizationSettings.config.body, {
        timeZone: value,
      });
      const mcp = await updateOverMcp({ args: { time_zone: value } });
      expect({ value, restAccepts, mcpAccepts: !mcp.isError }).toEqual({
        value,
        restAccepts: value !== "" && value !== long,
        mcpAccepts: restAccepts,
      });
    }
  });

  test("only roles that may update organization settings change the zone", async () => {
    for (const role of [
      "owner",
      "admin",
      "member",
      "intern",
      "external",
    ] as const) {
      const restAllows = hasMemberPermission(
        sessionMemberRole(role),
        updateOrganizationSettings.config.permissions,
      );
      const mcp = await updateOverMcp({
        args: { time_zone: "Europe/Prague" },
        memberRole: role,
      });
      expect({ role, mcpAllows: !mcp.isError }).toEqual({
        role,
        mcpAllows: restAllows,
      });
      expect(mcp.writes.length > 0).toBe(restAllows);
    }
  });
});

describe("reading the organization time zone", () => {
  const emptySnapshot = createFeatureAccessSnapshot({
    organizationId: "org_test",
    userId: "user_test",
    decisions: new Map(),
  });
  const row = (
    timeZone: TimeZoneId | null,
    practiceJurisdictions: PracticeJurisdiction[],
    timeLockedThroughMonth: string | null = null,
  ) =>
    projectOrganizationSettingsRow(
      {
        documentProcessingMode: "off",
        matterNumberPadding: 3,
        matterNumberPattern: "{SEQ}",
        documentNamePattern: null,
        citationStyle: null,
        matterNumberingEnabled: false,
        notificationDetailsHidden: false,
        protectAiActivity: false,
        practiceJurisdictions,
        promptCachingEnabled: true,
        aiInstructions: "",
        managedAIResidency: "eu",
        memoryExtractionEnabled: false,
        localRunMaxApprovalMode: "full_auto",
        localRunNetworkMode: "open",
        localRunNetworkDomains: [],
        desktopAIActions: "preferred",
        timeMinimumUnitMinutes: 6,
        timeEditWindowDays: 90,
        timeLockedThroughMonth,
        timeNarrativeRequired: true,
        timeZone,
      },
      emptySnapshot,
    );

  test("each offered country uses its sole zone or CLDR primary, otherwise UTC", () => {
    const primary = new Map<string, string>(Object.entries(zones));
    for (const countryCode of COUNTRY_CODES) {
      const available = new Intl.Locale(`und-${countryCode}`).getTimeZones();
      const expected =
        available?.length === 1
          ? available.at(0)
          : (primary.get(countryCode) ?? "UTC");
      const practice = [{ countryCode, isPrimary: true }];
      expect(row(null, practice)).toMatchObject({ timeZone: expected });
      expect(row(parseTimeZoneId("Asia/Tokyo"), practice)).toMatchObject({
        timeZone: "Asia/Tokyo",
        primaryJurisdictionTimeZone: expected,
      });
    }
  });

  test("the local invoice day crosses midnight once through both clock changes", () => {
    for (const [instant, utc, berlin, london] of [
      ["2026-03-28T22:59Z", "03-28", "03-28", "03-28"],
      ["2026-03-28T23:00Z", "03-28", "03-29", "03-28"],
      ["2026-03-29T00:59Z", "03-29", "03-29", "03-29"],
      ["2026-03-29T01:00Z", "03-29", "03-29", "03-29"],
      ["2026-03-29T22:00Z", "03-29", "03-30", "03-29"],
      ["2026-03-29T23:00Z", "03-29", "03-30", "03-30"],
      ["2026-10-24T22:00Z", "10-24", "10-25", "10-24"],
      ["2026-10-24T23:00Z", "10-24", "10-25", "10-25"],
      ["2026-10-25T00:59Z", "10-25", "10-25", "10-25"],
      ["2026-10-25T01:00Z", "10-25", "10-25", "10-25"],
      ["2026-10-25T22:59Z", "10-25", "10-25", "10-25"],
      ["2026-10-25T23:00Z", "10-25", "10-26", "10-25"],
    ] as const) {
      const now = Temporal.Instant.from(instant);
      for (const [countryCode, expected] of [
        ["DE", berlin],
        ["GB", london],
      ] as const) {
        const practice = [{ countryCode, isPrimary: true }];
        const old = row(parseTimeZoneId("UTC"), practice);
        const current = row(null, practice);
        expect(todayFor(old.timeZone, now).toString()).toBe(`2026-${utc}`);
        expect(todayFor(current.timeZone, now).toString()).toBe(
          `2026-${expected}`,
        );
      }
    }
  });

  test("a month closed in Berlin stays closed when the clock moves back to UTC", async () => {
    const now = Temporal.Instant.from("2026-09-30T22:30Z");
    const practice = [{ countryCode: "DE", isPrimary: true }] as const;
    const through = "2026-09-30";
    const closed = await updateOverRest({
      body: { timeLockedThroughMonth: through },
      stored: { timeZone: null, practiceJurisdictions: [...practice] },
      now,
    });
    expect(Result.isOk(closed.result)).toBe(true);
    expect(closed.writes).toEqual([{ timeLockedThroughMonth: through }]);
    const changed = await updateOverRest({
      body: { timeZone: "UTC" },
      stored: {
        timeZone: null,
        practiceJurisdictions: [...practice],
        timeLockedThroughMonth: through,
      },
      now,
    });
    expect(changed.writes).toEqual([{ timeZone: "UTC" }]);
    const saved = row(parseTimeZoneId("UTC"), [...practice], through);
    expect(saved.timeLockedThroughMonth).toBe(through);
    expect(
      timePeriodRefusal(through, saved.timeLockedThroughMonth),
    ).not.toBeNull();
    expect(
      timePeriodRefusal("2026-10-01", saved.timeLockedThroughMonth),
    ).toBeNull();
  });

  test("a chosen zone wins over the jurisdiction", () => {
    expect(
      row(parseTimeZoneId("Asia/Tokyo"), [
        { countryCode: "CZ", isPrimary: true },
      ]),
    ).toMatchObject({ timeZone: "Asia/Tokyo", timeZoneSource: "organization" });
  });

  test("an unset zone follows the primary practice jurisdiction", () => {
    for (const [countryCode, timeZone] of [
      ["CZ", "Europe/Prague"],
      ["SK", "Europe/Bratislava"],
      ["DE", "Europe/Berlin"],
      ["GB", "Europe/London"],
      ["PT", "Europe/Lisbon"],
      ["ES", "Europe/Madrid"],
      ["BR", "UTC"],
      ["RU", "UTC"],
    ] as const) {
      expect(
        row(null, [
          { countryCode: "US", isPrimary: false },
          { countryCode, isPrimary: true },
        ]),
      ).toMatchObject({ timeZone, timeZoneSource: "practice-jurisdiction" });
    }
    expect(projectOrganizationSettingsRow(null, emptySnapshot)).toMatchObject({
      timeZone: "UTC",
      timeZoneSource: "practice-jurisdiction",
    });
  });
});
