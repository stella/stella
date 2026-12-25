import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { API_FILE_SECURITY_REJECTED_ERROR_CODE } from "@stll/api-contract";
import { ZipArchive } from "@stll/docx-core/zip";
import { SKILL_REQUIRED_TOOLS_METADATA_KEY } from "@stll/skills";

import type { SafeDb } from "@/api/db/safe-db";
import { agentSkills } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { S3_OBJECT_WRITE_CERTAINTY } from "@/api/lib/s3";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createUploadSkill } from "./upload";

// Object storage standing in for the bucket: key to bytes.
const storedObjects = new Map<string, Uint8Array | string>();
const uploadSkill = createUploadSkill(async ({ data, key }) => {
  storedObjects.set(key, data);
  return S3_OBJECT_WRITE_CERTAINTY.CONFIRMED;
});

/**
 * A skill pack sent as a multipart body passes the same file scan as one
 * finalized through a presigned upload before its bytes are parsed.
 */

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await releaseRlsFixture();
});

const memberScopedDb = () =>
  driverScopedDb(createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

const memberSafeDb = (): SafeDb =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

const upload = async (file: File) =>
  await uploadSkill.handler(
    createTestHandlerContext<Parameters<typeof uploadSkill.handler>[0]>({
      scopedDb: memberScopedDb(),
      audit: auditRecorderDouble(),
      memberRole: sessionMemberRole("member"),
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      safeDb: memberSafeDb(),
      body: { scope: "private", file },
    }),
  );

const skillFile = (name: string, body: string) =>
  new File(
    [`---\nname: ${name}\ndescription: Upload scan test.\n---\n\n${body}\n`],
    "SKILL.md",
    { type: "text/markdown" },
  );

const installedCount = async (name: string) =>
  await testDb.$count(
    agentSkills,
    and(
      eq(agentSkills.organizationId, ids.orgA),
      eq(agentSkills.userId, ids.userA1),
      eq(agentSkills.slug, name),
    ),
  );

test("a pack the file scan rejects is refused and nothing is installed", async () => {
  const name = `scan-refused-${Bun.randomUUIDv7().slice(-8)}`;

  const result = await upload(
    skillFile(
      name,
      '<!DOCTYPE skill [<!ENTITY secret SYSTEM "file:///etc/passwd">]>',
    ),
  );

  if (!("code" in result)) {
    throw new TypeError("expected the upload to be refused");
  }
  expect(result.code).toBe(422);
  expect(result.response).toMatchObject({
    code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
  });
  expect(await installedCount(name)).toBe(0);
});

test("a pack with a binary asset is installed and keeps the asset's bytes", async () => {
  const name = `binary-asset-${Bun.randomUUIDv7().slice(-8)}`;
  const zip = new ZipArchive();
  zip.set(
    "SKILL.md",
    `---\nname: ${name}\ndescription: Upload scan test.\n---\n\nUse the logo.\n`,
  );
  zip.set("references/brand.md", "# Brand");
  zip.set("assets/logo.png", new Uint8Array([0x89, 0x50, 0xff, 0xfe]));
  const bytes = (await zip.generate({ compression: "store" })).buffer;

  const result = await upload(
    new File([bytes], `${name}.zip`, { type: "application/zip" }),
  );

  if ("code" in result) {
    throw new TypeError("expected the pack to be installed");
  }
  expect(result.name).toBe(name);
  expect(result.skippedFiles).toEqual([]);
  expect([...storedObjects.values()]).toContainEqual(
    new Uint8Array([0x89, 0x50, 0xff, 0xfe]),
  );
  expect(await installedCount(name)).toBe(1);
});

test("a clean pack is installed", async () => {
  const name = `scan-clean-${Bun.randomUUIDv7().slice(-8)}`;

  const result = await upload(skillFile(name, "Follow the checklist."));

  expect("code" in result).toBe(false);
  expect(await installedCount(name)).toBe(1);
});

test("a skill that names a tool stella does not have is refused", async () => {
  const name = `unknown-tool-${Bun.randomUUIDv7().slice(-8)}`;

  const result = await upload(
    new File(
      [
        `---\nname: ${name}\ndescription: Needs a missing tool.\nmetadata:\n  ${SKILL_REQUIRED_TOOLS_METADATA_KEY}: save_playbook save_playbok\n---\n\nBuild a playbook.\n`,
      ],
      "SKILL.md",
      { type: "text/markdown" },
    ),
  );

  if (!("code" in result)) {
    throw new TypeError("expected the upload to be refused");
  }
  expect(result.code).toBe(400);
  expect(JSON.stringify(result.response)).toContain("save_playbok");
  expect(await installedCount(name)).toBe(0);
});
