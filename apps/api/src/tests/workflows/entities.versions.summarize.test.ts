import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { entityVersions, fields } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import summarize from "@/api/handlers/entities/versions/summarize";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import {
  NO_COMPUTER_REFUSAL,
  RAN_ON_COMPUTER,
  withComputerAction,
} from "@/api/tests/helpers/ai-action-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  footnote,
  minimalDocx,
  withFootnote,
} from "@/api/tests/helpers/minimal-docx";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  summarize,
  "once a computer is connected it compares the third version with the second, and no version changes",
  async (verify, fixture) => {
    const { ids, testDb } = fixture;
    const second = createSafeId<"entityVersion">();
    const third = createSafeId<"entityVersion">();
    const store = startFakeS3();
    try {
      const storeFile = async (fileId: string, days: number) => {
        store.put(
          envBase.S3_BUCKET,
          createFileKey({
            organizationId: ids.orgA,
            workspaceId: ids.wsA1,
            fileId,
            mimeType: DOCX_MIME_TYPE,
          }),
          await withFootnote(
            await minimalDocx(
              `<w:p><w:r><w:t>Notice period: ${days} days.</w:t></w:r></w:p>`,
            ),
            footnote(`Cap: ${days * 100} EUR.`),
          ),
        );
      };
      const addVersion = async (
        id: typeof second,
        { versionNumber, days }: { versionNumber: number; days: number },
      ) => {
        const fileId = createSafeId<"userFile">();
        await storeFile(fileId, days);
        await testDb.insert(entityVersions).values({
          id,
          workspaceId: ids.wsA1,
          entityId: ids.entityA1,
          versionNumber,
        });
        await testDb.insert(fields).values({
          id: createSafeId<"field">(),
          workspaceId: ids.wsA1,
          propertyId: ids.filePropertyA1,
          entityVersionId: id,
          content: {
            version: 1,
            type: "file",
            id: fileId,
            fileName: "agreement-a.docx",
            mimeType: DOCX_MIME_TYPE,
            sizeBytes: 1024,
            encrypted: false,
            sha256Hex: "a".repeat(64),
            pdfFileId: null,
          },
        });
      };
      await storeFile(ids.fileObjectA1, 7);
      await addVersion(second, { versionNumber: 2, days: 14 });
      await addVersion(third, { versionNumber: 3, days: 30 });
      const summary = "The notice period increases from 14 to 30 days.";
      await withComputerAction(
        {
          fixture,
          actionKind: "versions.summarize",
          answer: JSON.stringify({ summary }),
        },
        async ({ asked, cloudCalls, context, openDesktop }) => {
          const request = () =>
            createTestHandlerContext<Parameters<typeof summarize.handler>[0]>({
              ...context,
              params: { entityId: ids.entityA1, versionId: third },
              query: {},
            });
          const versions = new Set(
            [ids.entityVersionA1, second, third].map((id, index) => ({
              id,
              versionNumber: index + 1,
              label: null,
              description: null,
            })),
          );
          await verify({
            read: async () => ({
              asked: asked().map((message) => ({
                oldest: message.includes("Notice period: 7 days."),
                removed: message.includes("- Notice period: 14 days."),
                added: message.includes("+ Notice period: 30 days."),
                note:
                  message.includes("- Note: Cap: 1400 EUR.") &&
                  message.includes("+ Note: Cap: 3000 EUR."),
              })),
              cloudCalls,
              versions: new Set(
                await testDb
                  .select({
                    id: entityVersions.id,
                    versionNumber: entityVersions.versionNumber,
                    label: entityVersions.label,
                    description: entityVersions.description,
                  })
                  .from(entityVersions)
                  .where(eq(entityVersions.entityId, ids.entityA1)),
              ),
            }),
            before: { asked: [], cloudCalls: [], versions },
            refused: request(),
            refusal: NO_COMPUTER_REFUSAL,
            recover: openDesktop,
            retry: request(),
            success: { summary, ranOn: RAN_ON_COMPUTER },
            after: {
              asked: [
                { oldest: false, removed: true, added: true, note: true },
              ],
              cloudCalls: [],
              versions,
            },
          });
        },
      );
    } finally {
      store.stop();
    }
  },
);
