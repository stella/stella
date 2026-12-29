import { startTransition, Suspense, use, useRef, useState } from "react";

import { panic, Result } from "better-result";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import {
  ActionSheetIOS,
  Alert,
  Platform,
  ScrollView,
  useWindowDimensions,
  View,
} from "react-native";
import { useNow, useTimeZone, useTranslations } from "use-intl";

import { resolveReferenceEdit } from "@stll/api-contract/matter-reference-edit";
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

import { ContactPicker } from "@/components/contact-picker";
import { DetailFieldRow } from "@/components/detail-field-row";
import { DisclosureIcon } from "@/components/direction-icons";
import { screenStyles } from "@/components/empty-state-screen";
import { LoadFailedCard } from "@/components/load-failure";
import { MatterParties } from "@/components/matter-parties";
import { MatterTeam } from "@/components/matter-team";
import { RoleFailureNotice, useCan } from "@/components/role";
import { useMatterFields } from "@/components/use-matter-fields";
import { useMatterWrite } from "@/components/use-matter-write";
import { useTextStart } from "@/components/use-text-start";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { EllipsisIcon } from "@/icons.gen";
import type { ApiError } from "@/state/api-request";
import type { ContactChoice } from "@/state/contacts";
import {
  archiveMatter,
  deleteMatter,
  duplicateMatter,
  matterNumberHint,
  readMatter,
  readMatterNumbering,
  unarchiveMatter,
  updateMatter,
} from "@/state/matter-detail";
import type { MatterDetail, MatterNumbering } from "@/state/matter-detail";
import { type MatterDraft, matterFieldValues } from "@/state/matter-fields";
import { useUiColors } from "@/theme";

type DetailLoad = Promise<Result<MatterDetail, ApiError>>;

/**
 * A matter's details, as the web's matter info sheet keeps them: its name
 * and number, its client, lead, members and parties, and what can be done
 * with the whole matter: copy it, archive or restore it, or delete it.
 */
const MatterInfoScreen = () => {
  const { workspaceId } = useLocalSearchParams<{ workspaceId: string }>();
  const t = useTranslations("matterInfo");
  const { state } = useSession();
  return (
    <>
      <Stack.Screen options={{ title: t("title") }} />
      {state.status === "signed-in" ? (
        <MatterInfo
          key={JSON.stringify([state.source.session()?.signInId, workspaceId])}
          matterId={workspaceId}
          source={state.source}
        />
      ) : null}
    </>
  );
};

const MatterInfo = ({
  matterId,
  source,
}: {
  matterId: string;
  source: AccessTokenSource;
}) => {
  const load = async () => await readMatter({ fetch, matterId, source });
  const fields = useMatterFields(source, matterId);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const [detail, setDetail] = useState<DetailLoad>(load);
  return (
    <ScrollView
      ref={scroll}
      alwaysBounceVertical={false}
      className="bg-background flex-1"
      contentContainerStyle={screenStyles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
    >
      <Suspense fallback={<Loader />}>
        <LoadedMatterInfo
          revealActions={() => scroll.current?.scrollTo({ y: 0 })}
          detail={detail}
          fields={fields}
          matterId={matterId}
          reload={() => {
            // Kept on screen while the fresh load arrives.
            startTransition(() => {
              setDetail(load());
            });
          }}
          source={source}
        />
      </Suspense>
    </ScrollView>
  );
};

const LoadedMatterInfo = ({
  detail,
  fields,
  matterId,
  reload,
  source,
  revealActions,
}: {
  revealActions: () => void;
  detail: DetailLoad;
  fields: ReturnType<typeof useMatterFields>;
  matterId: string;
  reload: () => void;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matterInfo");
  const { end } = useSession();
  const canUpdate = useCan({ workspace: ["update"] });
  const loaded = use(detail);
  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return (
      <>
        <Stack.Screen options={{ headerRight: () => null }} />
        <LoadFailedCard
          error={loaded.error}
          onRetry={reload}
          retryLabel={t("retry")}
          title={t("loadFailed")}
        />
      </>
    );
  }
  const matter = loaded.value;
  const archived = matter.status === "archived";
  // What the person's role may not change shows read-only, as on the web.
  const locked = archived || !canUpdate;
  return (
    <>
      {archived ? (
        <View className="px-1">
          <Text variant="caption">{t("archivedNotice")}</Text>
        </View>
      ) : null}
      <MatterActions
        revealActions={revealActions}
        matter={matter}
        reload={reload}
        source={source}
      />
      <RoleFailureNotice />
      <MatterFields
        locked={locked}
        fields={fields}
        matter={matter}
        reload={reload}
        source={source}
      />
      <MatterParties
        disabled={locked}
        key={`parties-${matter.status}`}
        matterId={matterId}
        source={source}
      />
    </>
  );
};

const FieldIssue = ({
  draft,
  disabled,
  retry,
}: {
  draft: MatterDraft | null;
  disabled: boolean;
  retry: (text: string) => void;
}) => {
  const t = useTranslations("matterInfo");
  if (!draft || draft.issue === null) {
    return null;
  }
  const failure =
    draft.issue === "unsaved"
      ? ({ kind: "failed", detail: undefined } as const)
      : writeFailure(draft.issue);
  return (
    <>
      <WriteFailureNotice failure={failure} message={t("saveFailed")} />
      {failure.kind === "failed" ? (
        <Button
          disabled={disabled}
          onPress={() => retry(draft.text)}
          variant="outline"
        >
          {t("retry")}
        </Button>
      ) : null}
    </>
  );
};

/** The matter's name and number, each saved when its field is left. */
const MatterFields = ({
  fields,
  locked,
  matter,
  reload,
  source,
}: {
  fields: ReturnType<typeof useMatterFields>;
  locked: boolean;
  matter: MatterDetail;
  reload: () => void;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matterInfo");
  const { drafts, saving, edit: typeText, discard, save, busy } = fields;
  const { name, reference } = matterFieldValues(drafts, matter);
  const disabled = locked || saving;

  const saveName = (text: string) => {
    if (locked || busy()) {
      typeText("name", text);
      return;
    }
    const next = text.trim();
    if (next === "" || next === matter.name) {
      discard("name");
      return;
    }
    save("name", text, reload);
  };

  const leaveReference = (text: string) => {
    if (locked || busy()) {
      typeText("reference", text);
      return;
    }
    const edit = resolveReferenceEdit({
      currentReference: matter.reference,
      nextReference: text,
      stampedVersionCount: matter.stampedVersionCount,
    });
    switch (edit.type) {
      case "discard":
        discard("reference");
        return;
      case "save":
        save("reference", text, reload);
        return;
      case "confirm":
        Alert.alert(
          t("referenceChangeTitle"),
          t("referenceChangeMessage", {
            count: matter.stampedVersionCount,
            newReference: edit.reference,
            oldReference: matter.reference,
          }),
          [
            {
              onPress: () => {
                discard("reference");
              },
              style: "cancel",
              text: t("cancel"),
            },
            {
              onPress: () => {
                save("reference", text, reload);
              },
              text: t("change"),
            },
          ],
        );
        return;
      default:
        edit satisfies never;
        panic(`Unhandled reference edit: ${String(edit)}`);
    }
  };

  const ui = useUiColors();
  const { width, fontScale } = useWindowDimensions();
  const stacked = width / fontScale < 340;
  const textAlign = useTextStart();
  const [editing, setEditing] = useState(false);
  const [showFormat, setShowFormat] = useState(false);
  const numberField = (
    <View className="border-border border-b">
      {locked ? (
        <DetailFieldRow
          label={t("number")}
          value={reference}
          expanded={showFormat}
          disabled={false}
          onPress={() => setShowFormat((shown) => !shown)}
        />
      ) : (
        <View className="min-h-13 flex-row items-center gap-x-2">
          <View
            className={
              stacked
                ? "flex-1 gap-1 py-1"
                : "flex-1 flex-row items-center gap-x-2"
            }
          >
            <Text variant="caption" className={stacked ? "" : "w-22"}>
              {t("number")}
            </Text>
            <Input
              unstyled
              className={stacked ? "min-h-11" : "min-h-11 flex-1"}
              style={{
                textAlign,
                ...(editing
                  ? { borderBottomWidth: 1, borderBottomColor: ui.foreground }
                  : {}),
              }}
              onFocus={() => setEditing(true)}
              onBlur={() => setEditing(false)}
              accessibilityLabel={t("number")}
              autoCapitalize="characters"
              autoCorrect={false}
              disabled={disabled}
              onChangeText={(text) => typeText("reference", text)}
              onEndEditing={({ nativeEvent }) =>
                leaveReference(nativeEvent.text)
              }
              returnKeyType="done"
              value={reference}
            />
          </View>
          {disabled ? null : (
            <View pointerEvents="none" aria-hidden>
              <DisclosureIcon
                open={editing}
                size={16}
                color={ui.mutedForeground}
              />
            </View>
          )}
        </View>
      )}
      {(locked ? showFormat : editing) ? (
        <View className="gap-1 pb-3">
          <NumberConvention source={source} typed={reference} />
          <View>
            <Text variant="caption">
              {reference.trim() === ""
                ? t("numberHintEmpty")
                : t("numberHint", { example: `${reference.trim()}/001` })}
            </Text>
          </View>
        </View>
      ) : null}
      <FieldIssue
        draft={drafts.reference}
        disabled={disabled}
        retry={leaveReference}
      />
    </View>
  );
  return (
    <View>
      <Input
        unstyled
        style={{
          textAlign,
          fontSize: 23,
          lineHeight: 30,
          fontWeight: "400",
        }}
        multiline
        scrollEnabled={false}
        submitBehavior="blurAndSubmit"
        className="mb-3 min-h-12"
        accessibilityLabel={t("name")}
        disabled={disabled}
        onChangeText={(text) => typeText("name", text)}
        onEndEditing={({ nativeEvent }) => saveName(nativeEvent.text)}
        returnKeyType="done"
        value={name}
      />
      <FieldIssue draft={drafts.name} disabled={disabled} retry={saveName} />
      <MatterClient
        locked={locked}
        matter={matter}
        reload={reload}
        source={source}
      />
      {/* Keyed by status, so archiving or restoring loads them afresh. */}
      <MatterTeam
        disabled={locked}
        key={`team-${matter.status}`}
        numberField={numberField}
        leadUserId={matter.leadUserId ?? null}
        matterId={matter.id}
        onChanged={reload}
        source={source}
      />
    </View>
  );
};

/**
 * Who the matter is for. A personal matter is given a client once, which
 * shares it with the team for good, so that asks first; a client matter's
 * client is replaced only if no one changed it meanwhile.
 */
const MatterClient = ({
  locked,
  matter,
  reload,
  source,
}: {
  locked: boolean;
  matter: MatterDetail;
  reload: () => void;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matterInfo");
  const { failure, saving, write } = useMatterWrite(source);
  const [choosing, setChoosing] = useState(false);
  // A client being added to the address book is not chosen yet.
  const [addingContact, setAddingContact] = useState(false);
  const current = matter.client ?? null;
  const clientAction = current === null ? t("setClient") : t("changeClient");

  const assign = (contact: ContactChoice) => {
    write(
      async () =>
        await updateMatter({
          change: {
            expectedClientId: current?.id ?? null,
            type: "clientId",
            value: contact.id,
          },
          fetch,
          matterId: matter.id,
          source,
        }),
      () => {
        setChoosing(false);
        reload();
      },
    );
  };

  const pick = (contact: ContactChoice | null) => {
    if (contact === null || contact.id === current?.id) {
      return;
    }
    if (current !== null) {
      assign(contact);
      return;
    }
    Alert.alert(
      t("promoteTitle"),
      t("promoteMessage", {
        clientName: contact.displayName,
        matterName: matter.name,
      }),
      [
        { style: "cancel", text: t("cancel") },
        {
          onPress: () => {
            assign(contact);
          },
          text: t("promote"),
        },
      ],
    );
  };

  return (
    <View className="gap-2">
      <View className="border-border border-y">
        <DetailFieldRow
          label={t("client")}
          value={current?.displayName ?? t("personal")}
          disabled={locked || saving || addingContact}
          expanded={choosing}
          onPress={() => setChoosing((open) => !open)}
          hint={choosing ? t("done") : clientAction}
        />
      </View>
      {current === null ? (
        <View className="px-1">
          <Text variant="caption">{t("personalDescription")}</Text>
        </View>
      ) : null}
      {choosing ? (
        <ContactPicker
          clearLabel={t("changeClient")}
          disabled={saving}
          onAddingChange={setAddingContact}
          onSelect={pick}
          selected={null}
          source={source}
        />
      ) : null}
      <WriteFailureNotice failure={failure} message={t("saveFailed")} />
    </View>
  );
};

/**
 * The organization's matter-number convention under the number field, as
 * the web's hint shows it: an example of the preferred format, and a warning
 * once the typed number departs from it. Nothing while it loads or if it
 * cannot be read: the number saves either way.
 */
const NumberConvention = ({
  source,
  typed,
}: {
  source: AccessTokenSource;
  typed: string;
}) => {
  const [numbering] = useState(
    async () => await readMatterNumbering({ fetch, source }),
  );
  return (
    <Suspense fallback={null}>
      <NumberConventionHint numbering={numbering} typed={typed} />
    </Suspense>
  );
};

const NumberConventionHint = ({
  numbering,
  typed,
}: {
  numbering: Promise<Result<MatterNumbering, ApiError>>;
  typed: string;
}) => {
  const t = useTranslations("matterInfo");
  const ui = useUiColors();
  const now = useNow();
  const timeZone = useTimeZone() ?? "UTC";
  const read = use(numbering);
  if (Result.isError(read)) {
    return null;
  }
  const hint = matterNumberHint(typed, read.value, { now, timeZone });
  return (
    <View className="gap-0.5">
      <Text variant="caption">
        {t("numberConvention", { example: hint.example })}
      </Text>
      {hint.departs ? (
        <Text style={{ color: ui.warningForeground }} variant="caption">
          {t("numberDeparts")}
        </Text>
      ) : null}
    </View>
  );
};

/**
 * What can be done with the whole matter, as the web's matter info offers
 * it to a role allowed to: a copy with or without its content, archiving or
 * restoring it, and deleting it once its name is typed to confirm. A role
 * allowed none of them sees none.
 */
const MatterActions = ({
  matter,
  reload,
  source,
  revealActions,
}: {
  revealActions: () => void;
  matter: MatterDetail;
  reload: () => void;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matterInfo");
  const router = useRouter();
  const { failure, saving, write } = useMatterWrite(source);
  const [open, setOpen] = useState(false);
  const tabs = useTranslations("tabs");
  const ui = useUiColors();
  const [deleteAttempted, setDeleteAttempted] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [typed, setTyped] = useState("");
  const canDuplicate = useCan({ workspace: ["create"] });
  const canArchive = useCan({ workspace: ["update"] });
  const canDelete = useCan({ workspace: ["delete"] });
  const archived = matter.status === "archived";
  const request = { fetch, matterId: matter.id, source };

  const duplicate = (includeContent: boolean) => {
    Alert.alert(
      t("duplicateTitle"),
      includeContent ? t("duplicateWithContentMessage") : t("duplicateMessage"),
      [
        { style: "cancel", text: t("cancel") },
        {
          onPress: () => {
            write(
              async (): Promise<
                Result<{ id: string; name: string | undefined }, ApiError>
              > => {
                const copied = await duplicateMatter({
                  ...request,
                  includeContent,
                });
                if (Result.isError(copied)) {
                  return Result.err(copied.error);
                }
                // The copy exists once the duplicate answers; its name is
                // only for the title, so a failed read still opens it.
                const copy = await readMatter({
                  fetch,
                  matterId: copied.value,
                  source,
                });
                return Result.ok({
                  id: copied.value,
                  name: Result.isOk(copy) ? copy.value.name : undefined,
                });
              },
              (copy) => {
                router.dismissAll();
                router.push({
                  pathname: "/matter/[workspaceId]",
                  params: {
                    workspaceId: copy.id,
                    ...(copy.name === undefined ? {} : { name: copy.name }),
                  },
                });
              },
            );
          },
          text: t("duplicate"),
        },
      ],
    );
  };

  const archive = () => {
    Alert.alert(t("archive"), t("archiveMessage"), [
      { style: "cancel", text: t("cancel") },
      {
        onPress: () => {
          write(
            async () => await archiveMatter(request),
            () => {
              router.dismissAll();
            },
          );
        },
        text: t("archive"),
      },
    ]);
  };

  const unarchive = () => {
    write(async () => await unarchiveMatter(request), reload);
  };

  const remove = () => {
    setDeleteAttempted(true);
    write(
      async () => await deleteMatter(request),
      () => {
        router.dismissAll();
      },
    );
  };

  const close = () => {
    setOpen(false);
    setDeleteAttempted(false);
    setConfirmingDelete(false);
    setTyped("");
  };
  const items: { title: string; run: () => void; destructive?: boolean }[] = [];
  if (canDuplicate && !archived) {
    items.push(
      { title: t("duplicate"), run: () => duplicate(false) },
      { title: t("duplicateWithContent"), run: () => duplicate(true) },
    );
  }
  if (canArchive) {
    items.push({
      title: archived ? t("unarchive") : t("archive"),
      run: archived ? unarchive : archive,
    });
  }
  if (canDelete) {
    items.push({
      title: t("delete"),
      destructive: true,
      run: () => {
        setConfirmingDelete(true);
        setOpen(true);
      },
    });
  }
  const choose = (index: number) => {
    const item = items[index];
    if (!item) {
      return;
    }
    if (!item.destructive) {
      close();
      revealActions();
    }
    item.run();
  };
  const showActions = () => {
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [...items.map((item) => item.title), t("cancel")],
          cancelButtonIndex: items.length,
          ...(canDelete ? { destructiveButtonIndex: items.length - 1 } : {}),
        },
        choose,
      );
      return;
    }
    setOpen(true);
  };
  if (!items.length) {
    return <Stack.Screen options={{ headerRight: () => null }} />;
  }
  return (
    <>
      <Stack.Screen
        options={{
          headerRight: () => (
            <Button
              variant="plain"
              className="size-11 items-center justify-center"
              accessibilityLabel={tabs("more")}
              disabled={saving}
              onPress={showActions}
            >
              <EllipsisIcon size={22} color={ui.foreground} />
            </Button>
          ),
        }}
      />
      <Sheet
        open={open}
        onOpenChange={(visible) => {
          if (!visible && !saving) {
            close();
          }
        }}
      >
        <SheetPopup>
          <SheetPanel>
            <SheetHeader>
              <SheetTitle>{t("actions")}</SheetTitle>
              <SheetClose disabled={saving}>{tabs("close")}</SheetClose>
            </SheetHeader>
            {confirmingDelete && canDelete ? (
              <MatterDelete
                matterName={matter.name}
                onCancel={close}
                onConfirm={remove}
                onType={setTyped}
                saving={saving}
                typed={typed}
              />
            ) : (
              items.map((item, index) => (
                <Button
                  key={item.title}
                  variant={item.destructive ? "destructive-ghost" : "ghost"}
                  disabled={saving}
                  onPress={() => choose(index)}
                >
                  {item.title}
                </Button>
              ))
            )}
            {confirmingDelete && deleteAttempted ? (
              <WriteFailureNotice failure={failure} message={t("saveFailed")} />
            ) : null}
          </SheetPanel>
        </SheetPopup>
      </Sheet>
      {open ? null : (
        <WriteFailureNotice failure={failure} message={t("saveFailed")} />
      )}
    </>
  );
};

/** Deleting the matter: a button, then its name typed to confirm. */
const MatterDelete = ({
  matterName,
  onCancel,
  onConfirm,
  onType,
  saving,
  typed,
}: {
  matterName: string;
  onCancel: () => void;
  onConfirm: () => void;
  onType: (typed: string) => void;
  saving: boolean;
  typed: string;
}) => {
  const t = useTranslations("matterInfo");
  return (
    <View className="gap-2">
      <View className="px-1">
        <Text variant="caption">{t("deleteMessage")}</Text>
      </View>
      <Input
        accessibilityLabel={t("typeName")}
        autoCapitalize="none"
        autoCorrect={false}
        autoFocus
        disabled={saving}
        onChangeText={onType}
        placeholder={matterName}
        value={typed}
      />
      <View className="flex-row gap-2">
        <Button
          className="flex-1"
          disabled={saving}
          onPress={onCancel}
          variant="outline"
        >
          {t("cancel")}
        </Button>
        <Button
          className="flex-1"
          disabled={saving || typed.trim() !== matterName}
          loading={saving}
          onPress={onConfirm}
          variant="destructive"
        >
          {t("delete")}
        </Button>
      </View>
    </View>
  );
};

export default MatterInfoScreen;
