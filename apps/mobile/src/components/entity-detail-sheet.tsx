import type { useTransition } from "react";
import { Suspense, use, useRef, useState } from "react";

import { Result } from "better-result";
import { ScrollView, StyleSheet, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { screenStyles } from "@/components/empty-state-screen";
import { LoadFailedCard } from "@/components/load-failure";
import { TaskEditor } from "@/components/task-editor";
import { createTaskReads } from "@/components/task-reads";
import type { TaskReads } from "@/components/task-reads";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import type { ApiError } from "@/state/api-request";
import { readEntityDetail } from "@/state/entity-detail";
import type { EntityDetail } from "@/state/entity-detail";
import { isKnownEntityKind } from "@/state/matter-entities";
import { useAppColors } from "@/theme";

/** What stays in view above the comment a task opens at. */
const LANDING_MARGIN = 96;

/**
 * One item's essentials, read once when the sheet opens. A task opens in
 * full, to be changed or deleted; once deleted, `onDeleted` closes it.
 */
export const EntityDetailSheet = ({
  commentId,
  entityId,
  fallbackHeader,
  inline = false,
  transition,
  onDeleted,
  source,
  workspaceId,
}: {
  /** The comment to open a task at. */
  commentId?: string | undefined;
  entityId: string;
  fallbackHeader?: React.ReactNode;
  inline?: boolean;
  transition: ReturnType<typeof useTransition>;
  onDeleted: () => void;
  source: AccessTokenSource;
  workspaceId: string;
}) => {
  const colors = useAppColors();
  const { end } = useSession();
  const read = async () => {
    const result = await readEntityDetail({
      fetch,
      source,
      workspaceId,
      entityId,
    });
    if (Result.isError(result) && result.error._tag === "SignedOutError") {
      end(source);
    }
    return result;
  };
  const [load, setLoad] = useState(read);
  // Held here, above the boundary below, whose content can start over.
  const [reads] = useState(() =>
    createTaskReads({ end, matterId: workspaceId, source, taskId: entityId }),
  );

  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const content = useRef<React.ComponentRef<typeof View>>(null);
  const landed = useRef(false);
  // Once: a later layout, as when a comment is written, leaves the reader be.
  const landOnComment = (row: React.ComponentRef<typeof View>) => {
    if (landed.current || content.current === null) {
      return;
    }
    landed.current = true;
    row.measureLayout(content.current, (_left, top) => {
      scroll.current?.scrollTo({
        animated: false,
        y: Math.max(0, top - LANDING_MARGIN),
      });
    });
  };

  return (
    <ScrollView
      innerViewRef={content}
      ref={scroll}
      alwaysBounceVertical={false}
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      style={[styles.sheet, { backgroundColor: colors.card }]}
    >
      <Suspense
        fallback={
          <>
            {fallbackHeader}
            <Loader style={styles.loading} />
          </>
        }
      >
        <LoadedEntity
          commentId={commentId}
          load={load}
          onCommentShown={landOnComment}
          fallbackHeader={fallbackHeader}
          inline={inline}
          transition={transition}
          onDeleted={onDeleted}
          onReload={() => {
            setLoad(read());
          }}
          reads={reads}
          source={source}
          workspaceId={workspaceId}
        />
      </Suspense>
    </ScrollView>
  );
};

const LoadedEntity = ({
  commentId,
  load,
  onCommentShown,
  fallbackHeader,
  inline = false,
  transition,
  onDeleted,
  onReload,
  reads,
  source,
  workspaceId,
}: {
  commentId: string | undefined;
  load: Promise<Result<EntityDetail, ApiError>>;
  onCommentShown: (row: React.ComponentRef<typeof View>) => void;
  fallbackHeader?: React.ReactNode;
  inline?: boolean;
  transition: ReturnType<typeof useTransition>;
  onDeleted: () => void;
  onReload: () => void;
  reads: TaskReads;
  source: AccessTokenSource;
  workspaceId: string;
}) => {
  const t = useTranslations("entity");
  const matter = useTranslations("matter");
  const format = useFormatter();
  const colors = useAppColors();
  const result = use(load);

  if (Result.isError(result)) {
    return result.error._tag === "SignedOutError" ? null : (
      <>
        {fallbackHeader}
        <LoadFailedCard
          error={result.error}
          onRetry={onReload}
          retryLabel={matter("retry")}
          title={t("loadFailed")}
        />
      </>
    );
  }

  const entity = result.value;
  const { kind } = entity;
  if (kind === "task") {
    return (
      <TaskEditor
        commentId={commentId}
        matterId={workspaceId}
        onCommentShown={onCommentShown}
        fallbackHeader={fallbackHeader}
        inline={inline}
        transition={transition}
        onClose={onDeleted}
        reads={reads}
        source={source}
        taskId={entity.entityId}
      />
    );
  }

  const untitled = entity.name === null || entity.name === "";
  // Versions belong to documents.
  const facts = [
    isKnownEntityKind(kind)
      ? { label: t("type"), value: matter(`kind.${kind}`) }
      : undefined,
    entity.currentVersionReference === null ||
    entity.currentVersionReference === undefined
      ? undefined
      : { label: t("reference"), value: entity.currentVersionReference },
    entity.currentVersionCreatedAt === null ||
    entity.currentVersionCreatedAt === undefined
      ? undefined
      : {
          label: t("currentVersion"),
          value: format.dateTime(new Date(entity.currentVersionCreatedAt), {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        },
  ].filter((fact) => fact !== undefined);

  return (
    <>
      {fallbackHeader}
      <Text
        accessibilityRole="header"
        style={[
          styles.title,
          { color: untitled ? colors.muted : colors.text },
          untitled ? styles.untitled : undefined,
        ]}
      >
        {untitled ? matter("untitled") : entity.name}
      </Text>
      {facts.length === 0 ? null : (
        <View style={[styles.facts, { borderColor: colors.border }]}>
          {facts.map((fact) => (
            <View
              key={fact.label}
              style={[styles.fact, { borderColor: colors.border }]}
            >
              <Text style={[styles.factLabel, { color: colors.muted }]}>
                {fact.label}
              </Text>
              <Text
                numberOfLines={2}
                style={[styles.factValue, { color: colors.text }]}
              >
                {fact.value}
              </Text>
            </View>
          ))}
        </View>
      )}
    </>
  );
};

const styles = StyleSheet.create({
  content: {
    ...screenStyles.readable,
    gap: 20,
    padding: 24,
  },
  fact: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: 12,
    justifyContent: "space-between",
    paddingVertical: 12,
  },
  factLabel: {
    fontSize: 15,
  },
  factValue: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "500",
    textAlign: "right",
  },
  facts: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  loading: {
    padding: 32,
  },
  sheet: {
    flex: 1,
  },
  title: {
    fontSize: 22,
    fontWeight: "700",
  },
  untitled: {
    fontWeight: "500",
  },
});
