import { panic } from "better-result";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";

import { rootDb } from "@/api/db/root";
import { entities } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import restoreVersion from "@/api/handlers/entities/versions/restore";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import * as queue from "@/api/lib/document-processing-enqueue";
import { createFileKey } from "@/api/lib/files/utils";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  EXPIRE_DESKTOP_EDIT_SESSIONS_TASK,
  expireDesktopEditSessions,
} from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { prepareEditSession } from "@/api/tests/helpers/desktop-edit-session";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";

const agreement = (text: string) => {
  const pdf = new PdfFixture();
  pdf.addPage().drawText(text, { x: 72, y: 700, size: 12 });
  return pdf.bytes();
};

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("browser PDF edit sessions", () => {
  test.each(["finish", "expiry"] as const)(
    "%s publishes the latest checkpoint once and retains the original PDF",
    async (ending) => {
      const clock = createTestClock();
      const original = agreement("The retainer is payable in 30 days.");
      const initialEdit = agreement("The retainer is payable in 45 days.");
      const lastEdit = agreement("The retainer is payable in 60 days.");
      setSystemTime(new Date(clock.now()));
      try {
        const fixture = await prepareEditSession({
          base: original,
          mimeType: PDF_MIME_TYPE,
        });
        try {
          const { document, f, store } = fixture;
          const neighbor = await f.addDocument({
            fileName: "Engagement-Letter.pdf",
            mimeType: PDF_MIME_TYPE,
          });
          const seeCurrent = async () =>
            await rootDb.query.entities.findFirst({
              columns: { currentVersionId: true },
              where: { id: { eq: document.entityId } },
            });
          const neighborBefore = await rootDb.query.entities.findFirst({
            where: { id: { eq: neighbor.entityId } },
          });
          const opened = await fixture.open({
            as: f.userId,
            onExpiry: "finalize",
            shownFieldId: document.fieldId,
          });
          expect(opened).toMatchObject({
            fileType: "pdf",
            resumedFromCheckpoint: false,
          });
          const first = await fixture.save(opened, initialEdit);
          const checkpointed = await fixture.read();
          expect(checkpointed.storedDraft).toEqual(initialEdit);
          expect(checkpointed.versions).toEqual([
            { id: document.entityVersionId },
          ]);
          expect(await seeCurrent()).toEqual({
            currentVersionId: document.entityVersionId,
          });

          expect(
            await fixture.requestOpen({
              as: f.userId,
              onExpiry: "finalize",
              shownFieldId: document.fieldId,
            }),
          ).toMatchObject({
            code: 409,
            response: { code: API_VERSION_CONFLICT_ERROR_CODE },
          });
          expect(await fixture.read()).toEqual(checkpointed);

          setSystemTime(
            new Date(checkpointed.session.tokenExpiresAt.getTime() + 1),
          );
          const resumed = await fixture.open({
            shownFieldId: document.fieldId,
            as: f.userId,
            onExpiry: "finalize",
          });
          expect(resumed).toMatchObject({
            fileType: "pdf",
            resumedFromCheckpoint: true,
            sessionId: opened.sessionId,
            lastCheckpointAt: first.checkpointedAt,
          });
          const latest = await fixture.save(resumed, lastEdit);
          const pending = await fixture.read();
          expect(pending.storedDraft).toEqual(lastEdit);
          expect(pending.versions).toEqual(checkpointed.versions);
          expect(await seeCurrent()).toEqual({
            currentVersionId: document.entityVersionId,
          });

          if (ending === "finish") {
            const finished = await fixture.finish(
              resumed,
              latest.rotatedSessionToken,
            );
            expect(finished).toMatchObject({
              outcome: "finalized",
              fileType: "pdf",
            });
            expect(
              await fixture.finish(resumed, latest.rotatedSessionToken),
            ).toEqual(finished);
          } else {
            const cutoff = new Date(
              pending.session.tokenExpiresAt.getTime() + 1,
            );
            setSystemTime(cutoff);
            const sweep = async () =>
              await expireDesktopEditSessions({
                db: rootDb,
                dueAt: DueSlot.of({ nextRunAt: cutoff }),
                job: createLeasedSchedulerJobFixture({
                  id: "pdf-edit-session-expiry",
                  task: EXPIRE_DESKTOP_EDIT_SESSIONS_TASK,
                  nextRunAt: cutoff,
                }),
                logger,
                payload: null,
                runId: createSafeId<"schedulerJobRun">(),
                scheduleContinuation: () => undefined,
                signal: new AbortController().signal,
              });
            await sweep();
            await sweep();
          }

          const published = await fixture.read();
          const publishedVersionId =
            published.session.finalizedVersionId ??
            panic("PDF draft was not published");
          expect(published.session.status).toBe("finalized");
          expect(published.versions.map(({ id }) => id).toSorted()).toEqual(
            [document.entityVersionId, publishedVersionId].toSorted(),
          );
          expect(await seeCurrent()).toEqual({
            currentVersionId: publishedVersionId,
          });
          const file = await rootDb.query.fields.findFirst({
            where: {
              entityVersionId: { eq: publishedVersionId },
              propertyId: { eq: published.session.propertyId },
            },
          });
          const content =
            file?.content.type === "file"
              ? file.content
              : panic("The published PDF version has no file");
          expect(content).toMatchObject({
            mimeType: PDF_MIME_TYPE,
            sha256Hex: sha256Hex(lastEdit),
          });
          const publishedKey = createFileKey({
            organizationId: f.organizationId,
            workspaceId: f.workspaceId,
            mimeType: content.mimeType,
            fileId: content.id,
          });
          expect(
            store.objects.get(`${envBase.S3_BUCKET}/${publishedKey}`)?.bytes,
          ).toEqual(lastEdit);
          expect(
            store.objects.get(`${envBase.S3_BUCKET}/${document.key}`)?.bytes,
          ).toEqual(original);
          expect(
            await rootDb.query.entities.findFirst({
              where: { id: { eq: neighbor.entityId } },
            }),
          ).toEqual(neighborBefore);
          expect(
            published.audits
              .filter(
                ({ action, resourceType }) =>
                  action === AUDIT_ACTION.CREATE &&
                  resourceType === AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
              )
              .map(({ resourceId }) => resourceId),
          ).toEqual([publishedVersionId]);
        } finally {
          await fixture.dispose();
        }
      } finally {
        setSystemTime();
      }
    },
  );

  test("a document made read-only keeps its checkpoint private", async () => {
    const fixture = await prepareEditSession({
      base: agreement("Rent 100"),
      mimeType: PDF_MIME_TYPE,
    });
    try {
      const { document, f } = fixture;
      const request = {
        as: f.userId,
        onExpiry: "finalize",
        shownFieldId: document.fieldId,
      } as const;
      const opened = await fixture.open(request);
      const edit = agreement("Rent 200");
      const saved = await fixture.save(opened, edit);
      await rootDb
        .update(entities)
        .set({ readOnly: true })
        .where(eq(entities.id, document.entityId));
      expect(await fixture.requestOpen(request)).toMatchObject({ code: 403 });
      expect(
        await fixture.finish(opened, saved.rotatedSessionToken),
      ).toMatchObject({ code: 403 });
      const retained = await fixture.read();
      expect(retained.storedDraft).toEqual(edit);
      expect(retained.versions).toEqual([{ id: document.entityVersionId }]);
    } finally {
      await fixture.dispose();
    }
  });

  test("keeps the PDF draft when another version becomes current", async () => {
    const clock = createTestClock();
    const base = agreement("The retainer is payable in 30 days.");
    const edit = agreement("The retainer is payable in 45 days.");
    setSystemTime(new Date(clock.now()));
    try {
      const fixture = await prepareEditSession({
        base,
        mimeType: PDF_MIME_TYPE,
      });
      const enqueue = spyOn(
        queue,
        "enqueueDocumentProcessingRun",
      ).mockImplementation(
        committedEnqueue("enqueueDocumentProcessingRun", async () => undefined),
      );
      try {
        const { document, f } = fixture;
        const opened = await fixture.open({
          as: f.userId,
          onExpiry: "finalize",
        });
        const saved = await fixture.save(opened, edit);
        const restored = await restoreVersion.handler(
          createTestHandlerContext<
            Parameters<typeof restoreVersion.handler>[0]
          >({
            safeDb: f.safeDb,
            scopedDb: f.scopedDb,
            audit: f.recordAuditEvent,
            workspaceId: f.workspaceId,
            session: { activeOrganizationId: f.organizationId },
            user: { id: fixture.colleagueId },
            params: {
              workspaceId: f.workspaceId,
              entityId: document.entityId,
              versionId: document.entityVersionId,
            },
          }),
        );
        const currentVersionId =
          "versionId" in restored
            ? restored.versionId
            : panic("The competing PDF version was not restored");
        expect(
          await fixture.finish(opened, saved.rotatedSessionToken),
        ).toMatchObject({
          code: 409,
          response: { code: "desktop_edit_session_draft_diverged" },
        });
        const state = await fixture.read();
        expect(state.session.status).toBe("open");
        expect(state.storedDraft).toEqual(edit);
        expect(state.versions.map(({ id }) => id).toSorted()).toEqual(
          [document.entityVersionId, currentVersionId].toSorted(),
        );
        expect(
          await rootDb.query.entities.findFirst({
            columns: { currentVersionId: true },
            where: { id: { eq: document.entityId } },
          }),
        ).toEqual({ currentVersionId });
        const currentFile = await rootDb.query.fields.findFirst({
          where: {
            entityVersionId: { eq: currentVersionId },
            propertyId: { eq: state.session.propertyId },
          },
          columns: { id: true },
        });
        const shownFieldId = currentFile?.id ?? panic("Missing current field");
        for (const shown of [{ shownFieldId }, {}]) {
          expect(
            await fixture.requestOpen({
              as: f.userId,
              onExpiry: "finalize",
              ...shown,
            }),
          ).toMatchObject({
            code: 409,
            response: { code: API_VERSION_CONFLICT_ERROR_CODE },
          });
        }
        const updated = agreement("The retainer is payable in 60 days.");
        await fixture.save(opened, updated, saved.rotatedSessionToken);
        const live = await fixture.read();
        expect(live.storedDraft).toEqual(updated);
        setSystemTime(new Date(live.session.tokenExpiresAt.getTime() + 1));
        const recovered = await fixture.open({
          as: f.userId,
          onExpiry: "finalize",
          shownFieldId,
        });
        expect(recovered).toMatchObject({
          resumedFromCheckpoint: true,
          sessionId: opened.sessionId,
        });
        expect((await fixture.read()).storedDraft).toEqual(updated);
        expect(
          await fixture.finish(recovered, recovered.sessionToken, "discard"),
        ).toMatchObject({ outcome: "no_changes" });
        const next = await fixture.open({
          as: f.userId,
          onExpiry: "finalize",
          shownFieldId,
        });
        expect(next.resumedFromCheckpoint).toBe(false);
        const latest = await fixture.save(next, agreement("Replacement"));
        expect(
          await fixture.finish(next, latest.rotatedSessionToken),
        ).toMatchObject({ outcome: "finalized" });
        expect((await fixture.read()).versions).toHaveLength(3);
      } finally {
        enqueue.mockRestore();
        await fixture.dispose();
      }
    } finally {
      setSystemTime();
    }
  });
});
