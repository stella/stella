import { Result } from "better-result";
import { eq } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { sha256Hex } from "@stll/sha256/node";

import { workspaces } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createDesktopDictationTranscriptEndpoint } from "@/api/handlers/dictation/desktop-transcript";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import type { SafeId } from "@/api/lib/branded-types";
import { readDesktopTranscriptMatter } from "@/api/lib/dictation/desktop-transcript-access";
import { createEntityFromBufferWithId } from "@/api/lib/entities/create-from-buffer";
import type { CreateEntityFromBufferDependencies } from "@/api/lib/entities/create-from-buffer";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { requestNativeExtractionRun } from "@/api/lib/search/process-extraction";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import {
  claimFixtureDeviceProof,
  createDesktopDeviceSigner,
} from "@/api/tests/helpers/desktop-device-proof";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  connectOwner,
  disconnectOwner,
} from "@/api/tests/helpers/owner-connection";
import { serveForTest, type TestServer } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type Options = NonNullable<
  Parameters<typeof createDesktopDictationTranscriptEndpoint>[0]
>;

export const TITLE = "Diktát – odpověď na mail";
export const PARAGRAPHS = [
  { startMs: 0, text: "Memo to file in Novák versus Stavby Praha." },
  { startMs: 102_000, text: "They propose a joint expert." },
];
export const FOLDER = {
  transcriptName: "Diktát – odpověď na mail – přepis",
  cleanedName: "Diktát – odpověď na mail – upravený text",
  instructionsLabel: "Pokyny k diktátu:",
};
export const CLEANED = {
  markdown: "## Odpověď\n\nDobrý den, **děkuji** za *zprávu*.",
  instructions: ["Udělej z toho e-mail."],
};
export const RECORDING = new TextEncoder().encode("recorded speech");
export const AUDIO = {
  name: "Diktát – odpověď na mail.m4a",
  mimeType: "audio/mp4",
  size: RECORDING.byteLength,
  sha256Hex: sha256Hex(RECORDING),
};

const dependencies: CreateEntityFromBufferDependencies = {
  broadcastWorkspaceResourceUpdated: () => undefined,
  enqueueEntitySearchRepairs,
  enqueueImageThumbnailOrMarkFailed: async () => await Promise.resolve(),
  enqueuePdfDerivativeOrMarkFailed: async () => await Promise.resolve(),
  flushEntitySearchRepairs: async () =>
    await Promise.resolve({ failed: 0, repaired: 0 }),
  processExtraction: async () => await Promise.resolve(),
  requestNativeExtractionRun,
};

export type Desktop = {
  emailVerified?: boolean;
  matters?: SafeId<"workspace">[];
  readMatter?: typeof readDesktopTranscriptMatter;
  readOnly?: boolean;
  userId?: SafeId<"user">;
};

export type TranscriptSaves = Awaited<ReturnType<typeof openTranscriptSaves>>;

/** A firm of its own, an empty file storage, and the desktop that saves there. */
export const openTranscriptSaves = async (database: TestDatabase) => {
  const ids = createTestIds();
  await setupRlsTestData(database, ids);
  const store = startFakeS3();
  connectOwner(null);
  const servers: TestServer[] = [];

  return {
    ids,
    store,

    /** Saves from a linked desktop: member A1's, which sees only matter A1,
     *  unless the test says otherwise. */
    save: async (
      body: Record<string, unknown>,
      {
        emailVerified = true,
        matters = [ids.wsA1],
        readMatter = readDesktopTranscriptMatter,
        readOnly = false,
        userId = ids.userA1,
      }: Desktop = {},
    ) => {
      const credential = "desktop-transcript-fixture";
      const device = await createDesktopDeviceSigner();
      const endpoint = createDesktopDictationTranscriptEndpoint({
        authorizeAccount: asTestRaw<NonNullable<Options["authorizeAccount"]>>(
          async (request: Request) =>
            Result.ok({
              consumedProof: await claimFixtureDeviceProof({
                credential,
                deviceJkt: device.deviceJkt,
                keyId: "linked-desktop",
                request: await device.signRequest({ credential, request }),
              }),
              featureAccessSnapshot: buildFeatureAccessSnapshot({
                enrolments: [],
                identity: { email: "member@example.test", emailVerified },
                organizationId: ids.orgA,
                userId,
              }),
              keyId: "linked-desktop",
              memberRole: readOnly
                ? authorizedMemberRole({
                    credential: {
                      permissions: { workspace: ["read"] },
                      type: "attenuated",
                    },
                    role: "member",
                  })
                : sessionMemberRole("member"),
              organizationId: ids.orgA,
              scopedDb: createScopedDb(database, matters, ids.orgA, userId),
              userId,
            }),
        ),
        createEntity: async (input) =>
          await createEntityFromBufferWithId({ ...input, dependencies }),
        readMatter,
      });
      const running = serveForTest(
        createHttpApp({
          middleware: [errorBoundary],
          routes: routes({ "/transcripts": { POST: endpoint } }),
        }),
      );
      servers.push(running);
      const response = await running.fetch(
        new Request("http://localhost/transcripts", {
          body: JSON.stringify({
            matterId: ids.wsA1,
            paragraphs: PARAGRAPHS,
            title: TITLE,
            ...body,
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      const answer: unknown = await response.json();
      return { answer, status: response.status };
    },

    archiveMatter: async () => {
      await database
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.archived })
        .where(eq(workspaces.id, ids.wsA1));
    },

    close: async () => {
      disconnectOwner();
      store.stop();
      await Promise.all(servers.map(async (server) => await server.stop()));
    },
  };
};
