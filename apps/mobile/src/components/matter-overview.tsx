import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { useRouter } from "expo-router";
import { Platform, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTimeZone, useTranslations } from "use-intl";

import { ListGroupAction, ListGroupHeader, listPlace } from "@stll/ui/list";
import { Loader } from "@stll/ui/loader";

import { useRevisedLoad } from "@/components/changes";
import { EmptyCard } from "@/components/empty-state-screen";
import { EntityRow } from "@/components/entity-row";
import { LoadFailedCard } from "@/components/load-failure";
import { listContentStyle } from "@/components/screen-content";
import { TaskRow } from "@/components/task-row";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { readFileProperty } from "@/state/document-upload";
import { readMatterOverview } from "@/state/matter-overview";
import type { MatterOverview as Overview } from "@/state/matter-overview";
import { dayAt, dueOf } from "@/state/tasks";
import type { TaskSummary } from "@/state/tasks";
import { useAppColors } from "@/theme";

type OverviewLoad = { readonly loadedAt: number; readonly overview: Overview };

const isSignedOut = ({ documents, tasks }: Overview) =>
  (Result.isError(documents) && documents.error._tag === "SignedOutError") ||
  (Result.isError(tasks) && tasks.error._tag === "SignedOutError");

/**
 * What a matter opens with: its next deadline as the one large
 * line, the open tasks after it, then the documents changed last. All its
 * tasks and all its files are one tap away.
 */
export const MatterOverview = ({
  source,
  workspaceId,
}: {
  source: AccessTokenSource;
  workspaceId: string;
}) => {
  const { end } = useSession();
  const timeZone = useTimeZone() ?? "UTC";
  // Looked up once: a matter's documents column does not change.
  const [fileField] = useState(async () => {
    const found = await readFileProperty({
      fetch,
      matterId: workspaceId,
      source,
    });
    return Result.isOk(found) ? found.value : null;
  });
  const loadOverview = async (): Promise<OverviewLoad> => {
    const overview = await readMatterOverview({
      fetch,
      fileField,
      matterId: workspaceId,
      source,
      today: dayAt(epochMilliseconds(), timeZone),
    });
    if (isSignedOut(overview)) {
      end(source);
    }
    return { loadedAt: epochMilliseconds(), overview };
  };
  const [load, setLoad] = useRevisedLoad(loadOverview, ["documents", "tasks"]);
  const [refreshing, startRefresh] = useTransition();

  return (
    <Suspense fallback={<Loader className="flex-1" />}>
      <LoadedOverview
        load={load}
        onReload={() => {
          startRefresh(() => {
            setLoad(loadOverview());
          });
        }}
        refreshing={refreshing}
        source={source}
        workspaceId={workspaceId}
      />
    </Suspense>
  );
};

const LoadedOverview = ({
  load,
  onReload,
  refreshing,
  source,
  workspaceId,
}: {
  load: Promise<OverviewLoad>;
  onReload: () => void;
  refreshing: boolean;
  source: AccessTokenSource;
  workspaceId: string;
}) => {
  const t = useTranslations("matter");
  const colors = useAppColors();
  const { bottom } = useSafeAreaInsets();
  const { loadedAt, overview } = use(load);

  // The session provider is already returning to sign-in.
  if (isSignedOut(overview)) {
    return null;
  }
  const { documents, tasks } = overview;
  // Nothing loaded: one failure, said once.
  const failure =
    Result.isError(tasks) && Result.isError(documents) ? tasks.error : null;

  return (
    <ScrollView
      className="bg-background flex-1"
      contentContainerStyle={listContentStyle(
        failure !== null,
        Platform.OS === "android" ? bottom : 0,
      )}
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={
        <RefreshControl
          onRefresh={onReload}
          refreshing={refreshing}
          tintColor={colors.muted}
        />
      }
    >
      {failure === null ? (
        <>
          <NextTasks
            loadedAt={loadedAt}
            onReload={onReload}
            source={source}
            tasks={tasks}
            workspaceId={workspaceId}
          />
          <RecentDocuments
            documents={documents}
            onReload={onReload}
            workspaceId={workspaceId}
          />
        </>
      ) : (
        <LoadFailedCard
          error={failure}
          onRetry={onReload}
          retryLabel={t("retry")}
          title={t("loadFailed")}
        />
      )}
    </ScrollView>
  );
};

const isDated = ({ dueDate }: TaskSummary) =>
  dueDate !== null && dueDate !== undefined;

/**
 * The next deadline in large, then the other open tasks the overview names.
 * The heading stays without any: it is the way to the closed ones and to a
 * new one.
 */
const NextTasks = ({
  loadedAt,
  onReload,
  source,
  tasks: read,
  workspaceId,
}: {
  loadedAt: number;
  onReload: () => void;
  source: AccessTokenSource;
  tasks: Overview["tasks"];
  workspaceId: string;
}) => {
  const t = useTranslations("matter");
  const emptyTitle = useTranslations("tasks")("emptyTitle");
  const router = useRouter();
  const today = dayAt(loadedAt, useTimeZone() ?? "UTC");
  const tasks = read.unwrapOr([]);
  const first = tasks.at(0);
  const lead = first !== undefined && isDated(first) ? first : undefined;
  const listed = lead === undefined ? tasks : tasks.slice(1);

  return (
    <>
      {lead === undefined ? null : (
        <TaskRow
          due={dueOf(lead.dueDate, today)}
          key={lead.id}
          place="lead"
          showMatter={false}
          source={source}
          task={lead}
        />
      )}
      <ListGroupHeader
        action={
          <ListGroupAction
            onPress={() => {
              router.push({
                pathname: "/matter/[workspaceId]/tasks",
                params: { workspaceId },
              });
            }}
          >
            {t("showAll")}
          </ListGroupAction>
        }
        first={lead === undefined}
      >
        {t("tasks")}
      </ListGroupHeader>
      {/* On its own the card would grow into the room left on the screen. */}
      {Result.isError(read) ? (
        <View>
          <LoadFailedCard
            error={read.error}
            onRetry={onReload}
            retryLabel={t("retry")}
            title={t("loadFailed")}
          />
        </View>
      ) : null}
      {Result.isOk(read) && tasks.length === 0 ? (
        <View>
          <EmptyCard title={emptyTitle} />
        </View>
      ) : null}
      {listed.map((task, index) => (
        <TaskRow
          due={dueOf(task.dueDate, today)}
          key={task.id}
          place={listPlace(index, listed.length)}
          showMatter={false}
          source={source}
          task={task}
        />
      ))}
    </>
  );
};

const RecentDocuments = ({
  documents: read,
  onReload,
  workspaceId,
}: {
  documents: Overview["documents"];
  onReload: () => void;
  workspaceId: string;
}) => {
  const t = useTranslations("matter");
  const router = useRouter();
  const documents = read.unwrapOr([]);
  return (
    <View>
      <ListGroupHeader
        action={
          <ListGroupAction
            onPress={() => {
              router.push({
                pathname: "/matter/[workspaceId]/files",
                params: { workspaceId },
              });
            }}
          >
            {t("showAll")}
          </ListGroupAction>
        }
      >
        {t("recentDocuments")}
      </ListGroupHeader>
      {Result.isError(read) ? (
        <LoadFailedCard
          error={read.error}
          onRetry={onReload}
          retryLabel={t("retry")}
          title={t("loadFailed")}
        />
      ) : null}
      {Result.isOk(read) && documents.length === 0 ? (
        <EmptyCard title={t("noDocuments")} />
      ) : null}
      {documents.map((document, index) => (
        <EntityRow
          depth={0}
          entity={document}
          folder={null}
          key={document.entityId}
          onPress={() => {
            router.push({
              pathname: "/document/[workspaceId]/[entityId]",
              params: {
                workspaceId,
                entityId: document.entityId,
                ...(document.name === null ? {} : { name: document.name }),
              },
            });
          }}
          place={listPlace(index, documents.length)}
        />
      ))}
    </View>
  );
};
