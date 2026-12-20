import { Suspense, use, useState, useTransition } from "react";

import { FlatList, View } from "react-native";
import { useTranslations } from "use-intl";

import { ENTITY_NAME_MAX_LENGTH } from "@stll/api-contract/entity-options";
import {
  resolveFileRenameSubmission,
  splitFileName,
} from "@stll/api-contract/file-name-edit";
import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Text } from "@stll/ui/text";

import { useChanged } from "@/components/changes";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { CheckIcon, FolderIcon } from "@/icons.gen";
import {
  changeMatterFile,
  folderTrail,
  listFileDestinations,
} from "@/state/matter-entities";
import type {
  FileChange,
  MatterEntity,
  MatterFolder,
} from "@/state/matter-entities";
import { useUiColors } from "@/theme";

export type FileAction = { type: FileChange["type"]; file: MatterEntity };
type Matter = { source: AccessTokenSource; workspaceId: string };

export const FileActionSheet = ({
  action: { file, type },
  onClose,
  source,
  workspaceId,
}: Matter & { action: FileAction; onClose: () => void }) => {
  const t = useTranslations("matter.fileActions");
  const info = useTranslations("matterInfo");
  const tabs = useTranslations("tabs");
  const changed = useChanged();
  const { end } = useSession();
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [saving, startSaving] = useTransition();
  const save = (change: FileChange) => {
    if (saving) {
      return;
    }
    startSaving(async () => {
      const result = await changeMatterFile({
        fetch,
        source,
        workspaceId,
        entityId: file.entityId,
        change,
      });
      if (result.isErr()) {
        if (result.error._tag === "SignedOutError") {
          end(source);
        } else {
          setFailure(writeFailure(result.error));
        }
        return;
      }
      changed("documents");
      onClose();
    });
  };
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
    >
      <SheetPopup>
        <SheetHeader>
          <SheetTitle>{t(type)}</SheetTitle>
          <SheetClose disabled={saving}>{tabs("close")}</SheetClose>
        </SheetHeader>
        <WriteFailureNotice failure={failure} message={info("saveFailed")} />
        {type === "rename" ? (
          <RenameFile
            currentName={file.name ?? ""}
            saving={saving}
            save={save}
          />
        ) : (
          <MoveFile
            file={file}
            source={source}
            workspaceId={workspaceId}
            saving={saving}
            save={save}
          />
        )}
      </SheetPopup>
    </Sheet>
  );
};

type Editor = { saving: boolean; save: (change: FileChange) => void };

const RenameFile = ({
  currentName,
  saving,
  save,
}: Editor & { currentName: string }) => {
  const t = useTranslations("matter.fileActions");
  const { baseName, extension } = splitFileName(currentName);
  const [draft, setDraft] = useState(baseName);
  const submission = resolveFileRenameSubmission({ currentName, draft });
  const valid =
    submission.type === "commit" &&
    submission.name.length <= ENTITY_NAME_MAX_LENGTH;
  const submit = () => {
    if (valid) {
      save({ type: "rename", name: submission.name });
    }
  };
  return (
    <SheetPanel>
      <View className="flex-row items-center gap-2">
        <Input
          accessibilityLabel={t("name")}
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
          className="flex-1"
          disabled={saving}
          maxLength={ENTITY_NAME_MAX_LENGTH}
          onChangeText={setDraft}
          onSubmitEditing={submit}
          returnKeyType="done"
          selectTextOnFocus
          value={draft}
        />
        {extension ? (
          <Text className="max-w-1/3" numberOfLines={1} variant="caption">
            {extension}
          </Text>
        ) : null}
      </View>
      <Button disabled={!valid} loading={saving} onPress={submit}>
        {t("rename")}
      </Button>
    </SheetPanel>
  );
};

const MoveFile = ({
  file,
  source,
  workspaceId,
  saving,
  save,
}: Matter & Editor & { file: MatterEntity }) => {
  const { end } = useSession();
  const [selection, select] = useState(file.parentId ?? null);
  const load = async (
    cursor: string | null,
    previous: ReadonlyMap<string, MatterFolder>,
  ) => {
    const page = await listFileDestinations({
      source,
      workspaceId,
      fetch,
      cursor,
    });
    if (page.isErr()) {
      if (page.error._tag === "SignedOutError") {
        end(source);
      }
      return { folders: previous, cursor, failed: true };
    }
    const folders = new Map(previous);
    for (const folder of page.value.items) {
      folders.set(folder.id, folder);
    }
    return { folders, cursor: page.value.nextCursor, failed: false };
  };
  const [pending, setPending] = useState(
    async () => await load(null, new Map()),
  );
  const [loading, startLoading] = useTransition();
  return (
    <Suspense fallback={<Loader />}>
      <Destinations
        pending={pending}
        loading={loading}
        selection={selection}
        select={select}
        file={file}
        saving={saving}
        save={save}
        more={(cursor, folders) =>
          startLoading(() => setPending(load(cursor, folders)))
        }
      />
    </Suspense>
  );
};

type FolderPage = {
  folders: ReadonlyMap<string, MatterFolder>;
  cursor: string | null;
  failed: boolean;
};
const Destinations = ({
  pending,
  loading,
  selection,
  select,
  file,
  saving,
  save,
  more,
}: Editor & {
  pending: Promise<FolderPage>;
  loading: boolean;
  selection: string | null;
  select: (id: string | null) => void;
  file: MatterEntity;
  more: (
    cursor: string | null,
    folders: ReadonlyMap<string, MatterFolder>,
  ) => void;
}) => {
  const t = useTranslations("matter");
  const ui = useUiColors();
  const { folders, cursor, failed } = use(pending);
  const destination = (id: string | null, label: string, trail: string) => {
    const selected = id === selection;
    const current = id === (file.parentId ?? null);
    return (
      <Button
        accessibilityState={{ selected }}
        disabled={saving || current}
        onPress={() => select(id)}
        size="row"
        variant="ghost"
      >
        <FolderIcon color={ui.mutedForeground} size={20} />
        <View className="flex-1">
          <Text variant="rowTitle">{label}</Text>
          {trail ? <Text variant="caption">{trail}</Text> : null}
          {current ? (
            <Text variant="caption">{t("fileActions.current")}</Text>
          ) : null}
        </View>
        {selected ? <CheckIcon color={ui.foreground} size={20} /> : null}
      </Button>
    );
  };
  return (
    <>
      <Text numberOfLines={2} variant="caption">
        {file.name || t("untitled")}
      </Text>
      <FlatList
        data={Array.from(folders.values())}
        keyExtractor={(folder) => folder.id}
        ListHeaderComponent={destination(null, t("fileActions.root"), "")}
        renderItem={({ item }) =>
          destination(
            item.id,
            item.name || t("untitled"),
            folderTrail(item, folders, t("untitled")),
          )
        }
        ListFooterComponent={
          failed || cursor !== null ? (
            <View className="gap-2">
              {failed ? (
                <Text variant="caption">{t("fileActions.loadFailed")}</Text>
              ) : null}
              <Button
                loading={loading}
                onPress={() => more(cursor, folders)}
                variant="outline"
              >
                {failed ? t("retry") : t("loadMore")}
              </Button>
            </View>
          ) : undefined
        }
      />
      <View className="pb-10">
        <Button
          disabled={selection === (file.parentId ?? null)}
          loading={saving}
          onPress={() => save({ type: "move", parentId: selection })}
        >
          {t("fileActions.moveHere")}
        </Button>
      </View>
    </>
  );
};
