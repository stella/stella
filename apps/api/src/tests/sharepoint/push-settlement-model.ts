import "@/api/tests/setup-env";

import { serveTests } from "@anomaly/tear/host";
import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";
import { sha256Hex } from "@stll/sha256/bun";

import {
  entities,
  entityVersions,
  sharepointFileLinks,
  sharepointPushAttempts,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import {
  PUSH_OUTCOME,
  pushLinkedDocument,
  readPushableLink,
  recognisePushConservatively,
  syncedPushableLink,
} from "@/api/handlers/sharepoint/sync/push-link";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { secretSchema } from "@/api/lib/secret-brands";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

import { replayDelayedRefusal } from "./delayed-refusal";
import { seedSharepointMatter } from "./postgres-matter";

const ref = { driveId: "b!litigationDocuments", itemId: "01COUNTERCLAIM" };
const writtenTags = (write: number) => [
  `"{${ref.itemId}},write-${write}"`,
  `"c:{${ref.itemId}},write-${write}"`,
];
const original = { eTag: '"{F7},1"', cTag: '"c:{F7},1"' };
const accessToken = v.parse(secretSchema, "graph-access-token");
const now = new Date("2026-11-30T08:00:00Z");
const actionTypes = [
  "save",
  "push",
  "delayed_refusal",
  "save_during_readback",
] as const;
type Action = { op: (typeof actionTypes)[number] };

const createApp = async (db: GatedTestDb) => {
  const { matter, cleanUp } = await seedSharepointMatter(db);
  const entityId = createSafeId<"entity">();
  const linkId = createSafeId<"sharepointFileLink">();
  const versions: SafeId<"entityVersion">[] = [];
  const graph = createFakeGraph();
  const events: AuditEvent[] = [];
  const { workspaceId, organizationId, userId } = matter;
  const safeDb = createSafeDb(
    markRlsDatabase(db),
    [workspaceId],
    organizationId,
    userId,
  );
  const save = async () => {
    const id = createSafeId<"entityVersion">();
    await db.transaction(async (tx) => {
      await tx.insert(entityVersions).values({
        id,
        entityId,
        workspaceId,
        versionNumber: versions.length + 1,
      });
      await tx
        .update(entities)
        .set({ currentVersionId: id })
        .where(eq(entities.id, entityId));
    });
    versions.push(id);
    return id;
  };
  const attempts = async () =>
    (
      await safeDb(
        async (tx) =>
          await tx
            .select()
            .from(sharepointPushAttempts)
            .where(eq(sharepointPushAttempts.linkId, linkId)),
      )
    ).unwrap();

  try {
    await db.insert(entities).values({
      id: entityId,
      workspaceId,
      kind: "document",
      name: "Halvorsen counterclaim",
    });
    await save();
    graph.put(ref.driveId, ref.itemId, original);
    graph.rewriteUploads(ref.driveId, ref.itemId);
    await db.insert(sharepointFileLinks).values({
      id: linkId,
      entityId,
      organizationId,
      workspaceId,
      ...ref,
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      syncUserId: userId,
      nextCheckAt: now,
      webUrl:
        "https://kanzlei-berger.sharepoint.com/sites/litigation/Counterclaim.txt",
      remoteEtag: original.eTag,
      remoteCtag: original.cTag,
      remoteContentHash: sha256Hex(graph.item(ref.driveId, ref.itemId).bytes),
    });
  } catch (error) {
    await cleanUp();
    throw error;
  }

  const versionNumberOf = (id: SafeId<"entityVersion"> | null) =>
    id === null ? null : versions.indexOf(id) + 1;
  const push = async (at = now) => {
    const found = (
      await safeDb(
        async (tx) => await readPushableLink(tx, { workspaceId, entityId }),
      )
    ).unwrap();
    const link = found && syncedPushableLink(found);
    if (!link) {
      return panic("The counterclaim needs a synced link");
    }
    const id = versions.at(-1) ?? panic("The counterclaim needs a draft");
    return (
      await pushLinkedDocument({
        accessToken,
        link,
        version: {
          id,
          bytes: Buffer.from(`Halvorsen counterclaim draft ${versions.length}`),
        },
        now: at,
        recognise: recognisePushConservatively,
        writer: {
          ...matter,
          safeDb,
          recordAuditEvent: (_tx, event) => {
            events.push(...(Array.isArray(event) ? event : [event]));
          },
        },
      })
    ).unwrap();
  };

  return {
    cleanUp,
    graph,
    save,
    push,
    async delayedRefusal() {
      const claims: (typeof sharepointPushAttempts.$inferSelect)[] = [];
      const outcomes = await replayDelayedRefusal({
        graph,
        first: push,
        async retry() {
          const before = (await attempts()).find(
            ({ entityVersionId }) => entityVersionId === versions.at(-1),
          );
          if (!before) {
            return panic("The delayed uploader must hold a claim");
          }
          claims.push(before);
          return await push(new Date(before.updatedAt.getTime() + 60 * 60_000));
        },
        async beforeReplacementUpload() {
          const restarted = (await attempts()).find(
            ({ entityVersionId }) => entityVersionId === versions.at(-1),
          );
          if (restarted) {
            claims.push(restarted);
          }
        },
      });
      const [before, restarted] = claims;
      expect(claims.length, "original-and-replacement-both-upload").toEqual(2);
      expect(restarted?.id === before?.id, "retry-reuses-attempt").toEqual(
        true,
      );
      expect(restarted?.status, "replacement-claim-still-started").toEqual(
        "started",
      );
      expect(restarted?.errorCode, "replacement-claim-has-no-error").toEqual(
        null,
      );
      return outcomes.map(({ type }) => type);
    },
    async observe() {
      const [link] = await db
        .select()
        .from(sharepointFileLinks)
        .where(eq(sharepointFileLinks.id, linkId));
      const [entity] = await db
        .select({ current: entities.currentVersionId })
        .from(entities)
        .where(eq(entities.id, entityId));
      if (!link || !entity) {
        return panic("The counterclaim and its link must remain available");
      }
      const remote = graph.item(ref.driveId, ref.itemId);
      return {
        version: versionNumberOf(entity.current),
        syncedVersion: versionNumberOf(link.syncedVersionId),
        status: link.status,
        linkTags: [link.remoteEtag, link.remoteCtag],
        remoteTags: [remote.eTag, remote.cTag],
        hashMatches: link.remoteContentHash === sha256Hex(remote.bytes),
        writes: graph.writes(),
        attempts: (await attempts())
          .map(
            ({
              entityVersionId,
              status,
              pushedEtag,
              pushedCtag,
              errorCode,
            }) => ({
              version: versionNumberOf(entityVersionId),
              status,
              tags: [pushedEtag, pushedCtag],
              errorCode,
            }),
          )
          .toSorted(
            (left, right) => (left.version ?? 0) - (right.version ?? 0),
          ),
        audits: events.map(({ metadata }) => metadata?.["operation"]),
      };
    },
  };
};

type App = Awaited<ReturnType<typeof createApp>>;
type ModelSnapshot = Awaited<ReturnType<App["observe"]>>;

const application = host<
  { app: App; close: () => Promise<void> },
  Action,
  string[],
  ModelSnapshot
>({
  async open() {
    const databaseUrl = process.env["DATABASE_URL"];
    if (process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true" || !databaseUrl) {
      return panic(
        "SharePoint settlement needs the service-backed PostgreSQL test lane",
      );
    }
    const ready = Promise.withResolvers<App>();
    const release = Promise.withResolvers<undefined>();
    const owning = withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const app = await createApp(openClient().db);
      ready.resolve(app);
      await release.promise;
      await app.cleanUp();
    });
    const app = await Promise.race([
      ready.promise,
      owning.then(() => panic("The PostgreSQL fixture closed before opening")),
    ]);
    return {
      app,
      async close() {
        release.resolve(undefined);
        await owning;
      },
    };
  },
  async act({ app }, { op }) {
    switch (op) {
      case "save":
        await app.save();
        return [];
      case "delayed_refusal":
        return await app.delayedRefusal();
      case "save_during_readback":
        app.graph.afterNextCommit(() => {
          app.graph.beforeNextDownload(async () => {
            await app.save();
          });
        });
        break;
      case "push":
        break;
      default:
        op satisfies never;
        return panic("Unknown SharePoint settlement action");
    }
    const outcome = await withTestFetch(app.graph.fetch, app.push);
    return [outcome.type];
  },
  observe: async ({ app }) => await app.observe(),
  close: async ({ close }) => await close(),
});

type ModelState = {
  current: number;
  synced: number | null;
  writes: number[];
  outcome: string[];
};

const initial = (): ModelState => ({
  current: 1,
  synced: null,
  writes: [],
  outcome: [],
});

const opening = [
  { op: "delayed_refusal" },
  { op: "push" },
  { op: "save" },
  { op: "save_during_readback" },
] as const satisfies readonly Action[];

const model = test<
  Action,
  ReturnType<typeof initial>,
  { application: typeof application }
>({
  id: "sharepoint-push-settlement",
  maxSteps: 10,
  state: initial,
  hosts: { application },
  choices: ({ state, step }) => {
    // Tear starts choices at step one. Exercise both races before varying the schedule.
    const action = opening.at(step - 1);
    if (action) {
      return [choice<Action>(action)];
    }
    return actionTypes
      .filter(
        (op) =>
          state.current !== state.synced || op === "save" || op === "push",
      )
      .map((op) => choice<Action>({ op }));
  },
  act(w, action) {
    const { state } = w;
    state.outcome = [];
    if (action.op === "save") {
      state.current += 1;
    } else if (state.synced === state.current) {
      state.outcome = [PUSH_OUTCOME.inSync];
    } else {
      state.synced = state.current;
      state.writes.push(state.current);
      state.outcome =
        action.op === "delayed_refusal"
          ? [PUSH_OUTCOME.superseded, PUSH_OUTCOME.pushed]
          : [PUSH_OUTCOME.pushed];
      if (action.op === "save_during_readback") {
        state.current += 1;
      }
    }
    w.hosts.application.send(action);
  },
  reply(w, _sent, outcome) {
    expect(outcome, "push-outcome").toEqual(w.state.outcome);
  },
  check({ state, snapshots: { application: observed } }) {
    const tags =
      state.writes.length === 0
        ? [original.eTag, original.cTag]
        : writtenTags(state.writes.length);
    expect(observed, "sharepoint-document-state").toEqual({
      version: state.current,
      syncedVersion: state.synced,
      status: "in_sync",
      linkTags: tags,
      remoteTags: tags,
      hashMatches: true,
      writes: state.writes.length,
      attempts: state.writes.map((version, index) => ({
        version,
        status: "committed",
        tags: writtenTags(index + 1),
        errorCode: null,
      })),
      audits: state.writes.map(() => "sharepoint_file_pushed"),
    });
  },
});

if (import.meta.main) {
  await serveTests([model]);
}
