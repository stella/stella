import { useMemo, useRef, useState } from "react";

import { Result } from "better-result";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import {
  Alert,
  Platform,
  ScrollView,
  StyleSheet,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useFormatter, useLocale, useTranslations } from "use-intl";

import { PREVIEW_UNAVAILABLE_ERROR_CODE } from "@stll/api-contract";
import type { FilePartDescriptor } from "@stll/api-contract/file-parts";
import type {
  SignaturePreview,
  SignedFileBinding,
} from "@stll/api-contract/signature";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import type { CommentPeople } from "@/components/document-viewer/comment-people";
import { DocumentView } from "@/components/document-viewer/document-view";
import type { DocumentMode } from "@/components/document-viewer/edit-transfer";
import { useDocumentFind } from "@/components/document-viewer/find-bar";
import { DeliveredReader } from "@/components/document-viewer/read-only-pages";
import { FIT_ZOOM, pageAppearance } from "@/components/document-viewer/zoom";
import type { ViewerAppearance } from "@/components/document-viewer/zoom";
import { EInvoiceDetails } from "@/components/e-invoice-details";
import { EmailReading } from "@/components/email-reading";
import { EmptyCard, screenStyles } from "@/components/empty-state-screen";
import { FileName } from "@/components/file-name";
import {
  ContainedFileList,
  FilePartList,
  FilePartOpenerProvider,
  FilePartRow,
} from "@/components/file-part-list";
import { LegalFilePreviewText } from "@/components/legal-file-preview-text";
import { LinkedScreenHeader } from "@/components/linked-screen-header";
import { MailboxMessages } from "@/components/mailbox-messages";
import { LucideGlyphs } from "@/components/ui/lucide-glyphs";
import { UnscannedContentNotice } from "@/components/unscanned-content-notice";
import {
  type EditingPhase,
  type SaveState,
  useDocumentEditing,
} from "@/components/use-document-editing";
import { useOpenDeliveredFile } from "@/components/use-open-delivered-file";
import {
  viewerBarClearance,
  ViewerControls,
} from "@/components/viewer-controls";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import {
  canOpenFiles,
  canPreviewFiles,
  discardOpenedFile,
  downloadDocument,
  previewOpenedFile,
  readOpenedFile,
} from "@/native/document-files";
import type { OpenedFile } from "@/native/document-files";
import { readPdfEngine } from "@/native/pdf-engine";
import { sendCommentMentions } from "@/state/document-comments";
import {
  isOffline,
  readDocumentEmailPart,
  readDocumentFile,
  readDocumentPart,
  readDocumentPartList,
  readOriginalDocumentFile,
} from "@/state/document-file";
import type {
  DocumentFile,
  LegalDocumentFile,
  UnscannedContent,
} from "@/state/document-file";
import { listTaskPeople } from "@/state/task-comments";
import { useAppColors } from "@/theme";

/** The key the original's control is busy under; part addresses are others. */
const ORIGINAL = "original";

type Failure = "offline" | "noFile" | "failed" | "unsupported" | "android";

const SIGNED_FILE_BINDING_KEYS = {
  digestMatches: "bindingMatches",
  digestDiffers: "bindingDiffers",
  notCompared: "bindingNotCompared",
} as const satisfies Record<SignedFileBinding, string>;

type Phase =
  | { readonly status: "opening" }
  | { readonly status: "failed"; readonly failure: Failure }
  | {
      readonly status: "legalPreview";
      readonly file: LegalDocumentFile & UnscannedContent;
    }
  | {
      readonly status: "open";
      readonly file: Exclude<DocumentFile, LegalDocumentFile>;
      readonly opened: OpenedFile;
      /** The viewer could not draw it; Quick Look may still show it. */
      readonly unrendered: boolean;
    };

/** Finds the current file, then downloads it to the phone for a viewer. */
const openDocument = async ({
  source,
  workspaceId,
  entityId,
  propertyId,
}: {
  source: AccessTokenSource;
  workspaceId: string;
  entityId: string;
  propertyId: string | undefined;
}): Promise<Phase> => {
  const file = await readDocumentFile({
    fetch,
    source,
    workspaceId,
    entityId,
    propertyId,
  });
  if (Result.isError(file)) {
    if (file.error._tag === "NoFileError") {
      return { status: "failed", failure: "noFile" };
    }
    return {
      status: "failed",
      failure: isOffline(file.error) ? "offline" : "failed",
    };
  }
  if (
    file.value.viewer === "asic" ||
    file.value.viewer === "signed-dossier" ||
    file.value.viewer === "cades" ||
    file.value.viewer === "email" ||
    file.value.viewer === "dataBox" ||
    file.value.viewer === "e-invoice" ||
    file.value.viewer === "signature" ||
    file.value.viewer === "structured-document" ||
    file.value.viewer === "zip" ||
    file.value.viewer === "mailbox"
  ) {
    return { status: "legalPreview", file: file.value };
  }
  if (
    !canOpenFiles() ||
    (file.value.viewer === "quick-look" && !canPreviewFiles())
  ) {
    return {
      status: "failed",
      failure:
        canOpenFiles() && Platform.OS === "android" ? "android" : "unsupported",
    };
  }
  const opened = await downloadDocument(file.value.url, file.value.fileName);
  if (Result.isError(opened)) {
    return {
      status: "failed",
      failure: opened.error.offline ? "offline" : "failed",
    };
  }
  return {
    status: "open",
    file: file.value,
    opened: opened.value,
    unrendered: false,
  };
};

/** Never settles: what the viewer gets once this screen has gone. */
const UNANSWERED = new Promise<never>(() => {
  // The web view that asked is gone; an answer sent to it would throw.
});

/**
 * One document of a matter, opened from its row. A Word document is laid out
 * by folio, a PDF drawn by Darkline, and a data box export shown as source
 * text. Other files open in Quick Look. Downloaded files are temporary.
 */
const DocumentScreen = () => {
  const {
    comment,
    file: propertyId,
    workspaceId,
    entityId,
    name,
  } = useLocalSearchParams<{
    /** The comment a notification points at, by its `documentCommentKey`. */
    comment?: string;
    /** Which of the document's files that comment is in. */
    file?: string;
    workspaceId: string;
    entityId: string;
    name?: string;
  }>();
  // A late viewer callback must never target another document or sign-in.
  const { state } = useSession();
  const signInId =
    state.status === "signed-in" ? state.source.session()?.signInId : null;
  const [attempt, setAttempt] = useState(0);
  return (
    <OpenedDocument
      comment={comment}
      entityId={entityId}
      key={JSON.stringify([
        workspaceId,
        entityId,
        propertyId,
        comment,
        signInId,
        attempt,
      ])}
      name={name}
      propertyId={propertyId}
      onRetry={() => {
        setAttempt((count) => count + 1);
      }}
      workspaceId={workspaceId}
    />
  );
};

const DocumentPreviewFallback = ({
  fileName,
  unrendered,
  onPreview,
  onRetry,
}: {
  fileName: string;
  unrendered: boolean;
  onPreview: () => void;
  onRetry: () => void;
}) => {
  const t = useTranslations("document");
  return (
    <View style={screenStyles.content}>
      <EmptyCard
        description={unrendered ? t("unrendered") : t("previewDescription")}
        title={fileName}
      >
        {unrendered ? null : (
          <Button className="mt-4" onPress={onPreview} variant="outline">
            {t("preview")}
          </Button>
        )}
        {unrendered ? (
          <Button className="mt-2" onPress={onRetry}>
            {t("retry")}
          </Button>
        ) : null}
      </EmptyCard>
    </View>
  );
};

type UseDocumentCommentsOptions = {
  /** The comment to show first, if the document was opened for one. */
  comment: string | undefined;
  sessionId: () => string | null;
  source: AccessTokenSource | null;
  workspaceId: string;
};

/** The people a document's comments name, and the comment it was opened for. */
const useDocumentComments = ({
  comment,
  sessionId,
  source,
  workspaceId,
}: UseDocumentCommentsOptions) => {
  const t = useTranslations("document");
  const tasks = useTranslations("tasks");
  const { end } = useSession();
  const [shown, setShown] = useState(comment);

  const tell = async (names: CommentNames) => {
    if (source === null) {
      return;
    }
    const sent = await sendCommentMentions({
      ...names,
      fetch,
      source,
      workspaceId,
    });
    if (Result.isOk(sent)) {
      return;
    }
    if (sent.error._tag === "SignedOutError") {
      end(source);
      return;
    }
    // Said even after the screen has gone: the comment is saved without it.
    Alert.alert(
      t("comments.notTold"),
      sent.error._tag === "ApiRequestError" ? sent.error.detail : undefined,
      [
        { style: "cancel", text: tasks("cancel") },
        {
          text: t("retry"),
          onPress: () => {
            void tell(names);
          },
        },
      ],
    );
  };

  return {
    commentWords: {
      failed: tasks("comments.peopleFailed"),
      nobody: tasks("comments.noPerson"),
      retry: t("retry"),
    },
    listCommentPeople: async (): Promise<CommentPeople> => {
      if (source === null) {
        return { type: "failed" };
      }
      const read = await listTaskPeople({
        fetch,
        matterId: workspaceId,
        source,
      });
      return Result.isOk(read)
        ? { type: "people", people: read.value }
        : { type: "failed" };
    },
    onCommentNamed: (commentId: number, userIds: string[]) => {
      const owner = sessionId();
      if (owner === null) {
        Alert.alert(t("comments.notTold"));
        return;
      }
      void tell({ commentId, sessionId: owner, userIds });
    },
    shownComment: shown,
    onCommentPlaced: (found: boolean) => {
      setShown(undefined);
      if (!found) {
        Alert.alert(t("comments.gone"));
      }
    },
  };
};

type CommentNames = {
  commentId: number;
  sessionId: string;
  userIds: string[];
};

/**
 * The viewer's web view may still ask for bytes, or be answered, after this
 * screen has gone; an answer sent to a removed web view throws, so none is.
 */
const useMountedRef = () => {
  const mounted = useRef(true);
  useMountEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  });
  return mounted;
};

type OpenedDocumentProps = {
  comment: string | undefined;
  workspaceId: string;
  entityId: string;
  name: string | undefined;
  onRetry: () => void;
  propertyId: string | undefined;
};

const OpenedDocument = ({
  comment,
  workspaceId,
  entityId,
  name,
  onRetry,
  propertyId,
}: OpenedDocumentProps) => {
  const colors = useAppColors();
  const scheme = useColorScheme();
  const t = useTranslations("document");
  const locale = useLocale();
  const router = useRouter();
  const { state } = useSession();
  const source = state.status === "signed-in" ? state.source : null;
  const [phase, setPhase] = useState<Phase>({ status: "opening" });
  const [ready, setReady] = useState(false);
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const search = useDocumentFind();
  const [zoom, setZoom] = useState(FIT_ZOOM);
  const [appearance, setAppearance] = useState<ViewerAppearance>("system");
  const mounted = useMountedRef();

  useExternalSyncEffect(() => {
    if (source === null) {
      return undefined;
    }
    let current = true;
    let opened: OpenedFile | null = null;
    const open = async () => {
      const result = await Result.tryPromise(
        async () =>
          await openDocument({ source, workspaceId, entityId, propertyId }),
      );
      if (result.isErr()) {
        if (current) {
          setPhase({ status: "failed", failure: "failed" });
        }
        return;
      }
      const next = result.value;
      if (next.status === "open") {
        opened = next.opened;
      }
      if (current) {
        setPhase(next);
      } else if (opened !== null) {
        discardOpenedFile(opened);
      }
    };
    void open();
    return () => {
      current = false;
      if (opened !== null) {
        discardOpenedFile(opened);
      }
    };
  }, [source, workspaceId, entityId, propertyId]);

  const showPreview = async (opened: OpenedFile) => {
    const shown = await previewOpenedFile(opened);
    // A preview already open is the one asked for.
    if (Result.isError(shown) && !shown.error.busy && mounted.current) {
      Alert.alert(t("failedTitle"), t("failure.failed"));
    }
  };
  const preview = useLatestCallback(showPreview);

  // Any other file opens in Quick Look straight away; closing it returns here,
  // where it can be opened again.
  const quickLook =
    phase.status === "open" && phase.file.viewer === "quick-look"
      ? phase.opened
      : null;
  useExternalSyncEffect(() => {
    if (quickLook !== null) {
      void preview(quickLook);
    }
  }, [quickLook, preview]);

  const [editMode, setEditMode] = useState<"editing" | "suggesting">("editing");
  const editableProperty =
    phase.status === "open" && phase.file.viewer === "docx"
      ? phase.file.propertyId
      : null;
  const target = useMemo(
    () =>
      editableProperty === null
        ? null
        : { workspaceId, entityId, propertyId: editableProperty },
    [workspaceId, entityId, editableProperty],
  );
  const editing = useDocumentEditing({
    source,
    target,
    viewedVersion: phase.status === "open" ? phase.file.versionNumber : null,
    // The edit is the document's new version: open it afresh.
    onFinished: onRetry,
  });
  const comments = useDocumentComments({
    comment,
    sessionId: editing.sessionId,
    source,
    workspaceId,
  });
  const mode = editing.canEdit ? editMode : "viewing";
  const chooseMode = (next: DocumentMode) => {
    if (!mounted.current || next === mode) {
      return;
    }
    if (next === "viewing") {
      editing.requestFinish();
      return;
    }
    setEditMode(next);
    if (mode === "viewing") {
      editing.requestEdit();
    }
  };
  const editingFile =
    editing.phase.status === "editing" || editing.phase.status === "finishing"
      ? editing.phase.file
      : null;

  const title =
    phase.status === "open" || phase.status === "legalPreview"
      ? phase.file.fileName
      : (name ?? t("title"));
  // Content the upload scan could not read is named above the file itself.
  const unscannedContent =
    phase.status === "open" || phase.status === "legalPreview"
      ? phase.file.unscannedContent
      : [];

  const searchable =
    ready &&
    phase.status === "open" &&
    !phase.unrendered &&
    phase.file.viewer !== "quick-look";
  const body = (() => {
    if (source === null || phase.status === "opening") {
      return <Loader style={styles.center} />;
    }
    if (phase.status === "failed") {
      return (
        <View style={screenStyles.content}>
          <EmptyCard
            description={t(`failure.${phase.failure}`)}
            title={t("failedTitle")}
          >
            {phase.failure === "noFile" ||
            phase.failure === "unsupported" ||
            phase.failure === "android" ? null : (
              <Button className="mt-4" onPress={onRetry} variant="outline">
                {t("retry")}
              </Button>
            )}
          </EmptyCard>
        </View>
      );
    }
    if (phase.status === "legalPreview") {
      return (
        <LegalFilePreview
          file={phase.file}
          key={phase.file.fieldId}
          onRetry={onRetry}
          showPreview={showPreview}
          source={source}
          workspaceId={workspaceId}
        />
      );
    }
    const { file } = phase;
    // While editing, the viewer shows the working copy the edit started from.
    const opened = editingFile ?? phase.opened;
    if (file.viewer === "quick-look" || phase.unrendered) {
      return (
        <DocumentPreviewFallback
          fileName={file.fileName}
          unrendered={phase.unrendered}
          onRetry={onRetry}
          onPreview={() => {
            void showPreview(opened);
          }}
        />
      );
    }
    return (
      <View style={screenStyles.screen}>
        <DocumentView
          {...comments}
          find={search.find}
          onFound={search.onFound}
          appearance={pageAppearance(
            appearance,
            scheme === "dark" ? "dark" : "light",
          )}
          dom={{ style: { flex: 1 } }}
          mode={mode}
          readEngine={readPdfEngine}
          // A new file, or a reload that drops what was typed, remounts it.
          fileName={file.fileName}
          key={`${opened.uri}#${String(editing.revision)}`}
          kind={file.viewer}
          locale={locale}
          onFailed={() => {
            if (mounted.current) {
              if (file.viewer === "docx") {
                editing.viewerFailed();
              }
              setPhase({ ...phase, unrendered: true });
            }
          }}
          onEditDirty={(generation) => {
            if (mounted.current) {
              editing.editDirty(generation);
            }
          }}
          onEditSaved={async (receipt, final, generation) =>
            mounted.current
              ? await editing.editSaved(receipt, final, generation)
              : false
          }
          onReady={() => {
            if (mounted.current) {
              setReady(true);
              editing.viewerReady();
            }
          }}
          readChunk={async (offset: number, length: number) => {
            const slice = await readOpenedFile(opened, offset, length);
            return mounted.current ? slice : await UNANSWERED;
          }}
          clearance={viewerBarClearance(insets.bottom)}
          saveRequest={editing.saveRequest}
          size={opened.size}
          writeEdit={(offset: number, base64: string) => {
            if (mounted.current) {
              editing.writeEdit(offset, base64);
            }
          }}
          zoom={zoom}
        />
        {ready ? (
          <ViewerControls
            modePicker={
              editableProperty !== null &&
              (editing.phase.status === "viewing" || editing.canEdit)
                ? { mode, select: chooseMode }
                : undefined
            }
            appearance={appearance}
            onAppearance={setAppearance}
            onZoom={setZoom}
            zoom={zoom}
          />
        ) : (
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, styles.center]}
          >
            <Loader />
          </View>
        )}
      </View>
    );
  })();

  return (
    <View style={[screenStyles.screen, { backgroundColor: colors.background }]}>
      <LinkedScreenHeader title={title} fallback="/matters" />
      <Stack.Screen
        options={{
          headerRight: () => (
            <View
              className="flex-row items-center gap-2"
              style={{ maxWidth: windowWidth - HEADER_LEADING_WIDTH }}
            >
              {searchable ? search.button : null}
              {editing.phase.status === "viewing" ? (
                <Button
                  accessibilityLabel={t("details")}
                  hitSlop={8}
                  onPress={() => {
                    router.push({
                      pathname: "/matter/[workspaceId]/[entityId]",
                      params: { workspaceId, entityId },
                    });
                  }}
                  size="icon-sm"
                  variant="ghost"
                >
                  <LucideGlyphs color={colors.text} name="info" size={22} />
                </Button>
              ) : (
                <EditingStatus
                  onDone={editing.requestFinish}
                  phase={editing.phase.status}
                  saveState={editing.saveState}
                />
              )}
            </View>
          ),
          title,
        }}
      />
      <UnscannedContentNotice reasons={unscannedContent} />
      {searchable ? search.bar : null}
      {body}
    </View>
  );
};

/**
 * Opens the sheet that saves one part of the file into a matter. Saving a part
 * only names it to the server, so it needs no native viewer.
 */
const usePartSave = ({
  workspaceId,
  fieldId,
}: {
  workspaceId: string;
  fieldId: string;
}) => {
  const router = useRouter();
  return ({ part, fileName, sizeBytes }: FilePartDescriptor) => {
    router.push({
      pathname: "/part/save",
      params: {
        workspaceId,
        fieldId,
        part,
        name: fileName ?? "",
        size: String(sizeBytes),
      },
    });
  };
};

/** A signature file: who signed (unverified) and what it signs or carries. */
const SignaturePreviewBody = ({
  file,
  signature,
}: {
  file: LegalDocumentFile;
  signature: Extract<SignaturePreview, { type: "signature" }>;
}) => {
  const { workspaceId } = useLocalSearchParams<{ workspaceId: string }>();
  const signedFile = useTranslations("signedFile");
  const format = useFormatter();
  const router = useRouter();
  const { document, packaging, signedFiles, signers, statedFileNames } =
    signature;
  const listed = new Set(signedFiles.map(({ fileName }) => fileName));
  const unlisted = statedFileNames.filter((name) => !listed.has(name));
  return (
    <>
      <Text accessibilityRole="header" selectable variant="headline">
        {document?.fileName ?? file.fileName}
      </Text>
      <Text variant="caption">{signedFile("unverified")}</Text>
      <View>
        <Text accessibilityRole="header" variant="label">
          {signedFile("signers")}
        </Text>
        {signers.map((signer) => (
          <View key={signer.id}>
            <Text selectable>{signer.name ?? signedFile("unknownSigner")}</Text>
            {signer.signedAt !== null && (
              <Text variant="caption">
                {signedFile("signedAt", {
                  time: format.dateTime(new Date(signer.signedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </Text>
            )}
          </View>
        ))}
      </View>
      {packaging === "detached" && (
        <View>
          <Text accessibilityRole="header" variant="label">
            {signedFile("signs")}
          </Text>
          {signedFiles.length === 0 && (
            <Text variant="caption">{signedFile("signedFileMissing")}</Text>
          )}
          {signedFiles.map(({ entityId, fileName, binding }) => (
            <View key={entityId}>
              <Button
                hitSlop={8}
                onPress={() => {
                  router.push({
                    pathname: "/document/[workspaceId]/[entityId]",
                    params: { workspaceId, entityId },
                  });
                }}
                size="inline"
                variant="link"
              >
                <FileName name={fileName} variant="label" />
              </Button>
              <Text variant="caption">
                {signedFile(SIGNED_FILE_BINDING_KEYS[binding])}
              </Text>
            </View>
          ))}
          {unlisted.length > 0 && (
            <>
              <Text variant="caption">{signedFile("statedFilesMissing")}</Text>
              {unlisted.map((fileName) => (
                <Text key={fileName} selectable>
                  {fileName}
                </Text>
              ))}
            </>
          )}
          {signedFiles.some(({ binding }) => binding !== "notCompared") && (
            <Text variant="caption">{signedFile("digestNote")}</Text>
          )}
        </View>
      )}
      {packaging !== "detached" &&
        (document?.text.trim() ? (
          <Text selectable>{document.text}</Text>
        ) : (
          <Text variant="caption">{signedFile("noReadableContent")}</Text>
        ))}
    </>
  );
};

const useDocumentParts = ({
  source,
  workspaceId,
  fieldId,
  showPreview,
}: {
  source: AccessTokenSource;
  workspaceId: string;
  fieldId: string;
  showPreview: (file: OpenedFile) => Promise<void>;
}) => {
  const {
    opening,
    reader,
    open: openDelivered,
  } = useOpenDeliveredFile(showPreview);
  const openOriginal = async () => {
    await openDelivered(
      ORIGINAL,
      async () =>
        await readOriginalDocumentFile({ fetch, source, workspaceId, fieldId }),
    );
  };
  const partOpener = canOpenFiles()
    ? {
        opening,
        open: (part: string, mediaType: string) => {
          void openDelivered(
            part,
            async () =>
              await readDocumentPart({
                fetch,
                source,
                workspaceId,
                fieldId,
                part,
                mediaType,
              }),
          );
        },
        list: async (part: string) =>
          await readDocumentPartList({
            fetch,
            source,
            workspaceId,
            fieldId,
            part,
          }),
      }
    : null;
  return { opening, reader, openOriginal, partOpener };
};

const LegalFilePreview = ({
  file,
  onRetry,
  showPreview,
  source,
  workspaceId,
}: {
  file: LegalDocumentFile;
  onRetry: () => void;
  showPreview: (file: OpenedFile) => Promise<void>;
  source: AccessTokenSource;
  workspaceId: string;
}) => {
  const t = useTranslations("document");
  const common = useTranslations("common");
  const signedFile = useTranslations("signedFile");
  const structuredDocument = useTranslations("structuredDocument");
  const eInvoice = useTranslations("eInvoice");
  const fileParts = useTranslations("fileParts");
  const mailbox = useTranslations("mailbox");
  const { fieldId, preview, viewer } = file;
  const { opening, reader, openOriginal, partOpener } = useDocumentParts({
    source,
    workspaceId,
    fieldId,
    showPreview,
  });
  const savePart = usePartSave({ workspaceId, fieldId });

  const previewBody = (() => {
    if (viewer === "cades" && Result.isOk(preview)) {
      const { content, fileName, invoice, layers, text, textFormat } =
        preview.value;
      return (
        <>
          {content === null ? (
            <Text accessibilityRole="header" selectable variant="headline">
              {fileName}
            </Text>
          ) : (
            <FilePartList
              items={[content]}
              title={signedFile("signedContent")}
            />
          )}
          <Text variant="caption">{signedFile("unverified")}</Text>
          {layers.map(({ id, signers }, index) => (
            <View key={id}>
              <Text accessibilityRole="header" variant="label">
                {signedFile("layer", { number: index + 1 })}
              </Text>
              {signers.map((signer) => (
                <Text key={signer.id} selectable>
                  {signer.name ?? signedFile("unknownSigner")}
                </Text>
              ))}
            </View>
          ))}
          {invoice !== null && <EInvoiceDetails preview={invoice} />}
          {invoice === null &&
            (text.trim() ? (
              <LegalFilePreviewText format={textFormat} text={text} />
            ) : (
              <Text variant="caption">{signedFile("noReadableContent")}</Text>
            ))}
        </>
      );
    }
    if (viewer === "signature" && Result.isOk(preview)) {
      return <SignaturePreviewBody file={file} signature={preview.value} />;
    }
    if (preview.status === "ok") {
      if (viewer === "email") {
        return <EmailReading read={preview.value} />;
      }
      if (viewer === "asic") {
        return (
          <>
            <Text variant="caption">{signedFile("unverified")}</Text>
            {preview.value.members.map(
              ({ status, text, textFormat, ...member }) => (
                <View key={member.part}>
                  <FilePartRow item={member} />
                  {status !== "unavailable" && text.trim() ? (
                    <LegalFilePreviewText format={textFormat} text={text} />
                  ) : null}
                  {status === "truncated" && (
                    <Text variant="caption">{common("previewTruncated")}</Text>
                  )}
                  {status === "unavailable" && (
                    <Text variant="caption">
                      {signedFile("noReadableContent")}
                    </Text>
                  )}
                </View>
              ),
            )}
          </>
        );
      }
      if (viewer === "e-invoice") {
        if (preview.value.type === "invoice") {
          return <EInvoiceDetails preview={preview.value.invoice} />;
        }
        // XML that holds no invoice shows its own indented text.
        return (
          <>
            <LegalFilePreviewText format="plain" text={preview.value.text} />
            {preview.value.truncated && (
              <Text variant="caption">{common("previewTruncated")}</Text>
            )}
          </>
        );
      }
      if (viewer === "zip") {
        return (
          <ContainedFileList
            files={preview.value.files}
            searchable
            title={fileParts("files")}
          />
        );
      }
      if (viewer === "mailbox") {
        return (
          <MailboxMessages
            preview={preview.value}
            readMessage={async (part) =>
              await readDocumentEmailPart({
                fetch,
                source,
                workspaceId,
                fieldId,
                part,
              })
            }
          />
        );
      }
      if (viewer === "signed-dossier") {
        const { documents, signers } = preview.value;
        return (
          <>
            {preview.value.receipt && (
              <Text accessibilityRole="header" variant="headline">
                {signedFile("deliveryReceipt")}
              </Text>
            )}
            <Text variant="caption">{signedFile("unverified")}</Text>
            <View>
              <Text accessibilityRole="header" variant="label">
                {signedFile("signers")}
              </Text>
              {signers.length === 0 ? (
                <Text variant="caption">{signedFile("noSigners")}</Text>
              ) : (
                signers.map((signer) => (
                  <Text key={signer.id} selectable>
                    {signer.name ?? signedFile("unknownSigner")}
                  </Text>
                ))
              )}
            </View>
            {documents.map(
              ({ id, fileName, part, status, text, textFormat }) => (
                <View key={id}>
                  {part === null ? (
                    <Text accessibilityRole="header" selectable variant="label">
                      {fileName}
                    </Text>
                  ) : (
                    <FilePartRow item={{ ...part, fileName }} />
                  )}
                  {status !== "unavailable" && text.trim() ? (
                    <LegalFilePreviewText format={textFormat} text={text} />
                  ) : null}
                  {status === "truncated" && (
                    <Text variant="caption">{common("previewTruncated")}</Text>
                  )}
                  {status === "unavailable" && (
                    <Text variant="caption">
                      {signedFile("noReadableContent")}
                    </Text>
                  )}
                </View>
              ),
            )}
          </>
        );
      }
      if (viewer === "structured-document") {
        return (
          <>
            <Text variant="caption">{structuredDocument("textOnly")}</Text>
            <LegalFilePreviewText format="plain" text={preview.value.text} />
            {preview.value.truncated && (
              <Text variant="caption">{common("previewTruncated")}</Text>
            )}
          </>
        );
      }
      if (!("text" in preview.value)) {
        return null;
      }
      if (viewer !== "dataBox") {
        return <Text selectable>{preview.value.text}</Text>;
      }
      return (
        <>
          <Text selectable>{preview.value.text}</Text>
          <FilePartList items={preview.value.files} />
        </>
      );
    }
    const { error } = preview;
    const unreadable =
      error._tag === "ApiRequestError" &&
      error.code === PREVIEW_UNAVAILABLE_ERROR_CODE;
    const requestFailure = isOffline(error)
      ? "failure.offline"
      : "failure.failed";
    const unreadableMessages = {
      dataBox: t("failure.dataBoxUnreadable"),
      "structured-document": structuredDocument("noReadableContent"),
      // Any XML file is offered to the invoice reader; refused, it is not text.
      "e-invoice": eInvoice(
        file.viewer === "e-invoice" && file.format === "xml"
          ? "xmlUnreadable"
          : "unreadable",
      ),
      asic: signedFile("unreadable"),
      zip: fileParts("archiveUnreadable"),
      mailbox: mailbox("unreadable"),
      cades: signedFile("unreadable"),
      email: t(requestFailure),
      "signed-dossier": signedFile("unreadable"),
      signature: signedFile("unreadable"),
    } satisfies Record<typeof viewer, string>;
    const unreadableMessage = unreadableMessages[viewer];
    return (
      <EmptyCard
        description={unreadable ? unreadableMessage : t(requestFailure)}
        title={t("failedTitle")}
      >
        {unreadable ? null : (
          <Button className="mt-4" onPress={onRetry} variant="outline">
            {t("retry")}
          </Button>
        )}
      </EmptyCard>
    );
  })();

  return (
    <ScrollView
      contentContainerStyle={screenStyles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      <DeliveredReader {...reader} />
      {canOpenFiles() ? (
        <Button
          loading={opening === ORIGINAL}
          onPress={() => {
            void openOriginal();
          }}
          variant="outline"
        >
          {t("openOriginal")}
        </Button>
      ) : null}
      <FilePartOpenerProvider opener={partOpener} save={savePart}>
        {previewBody}
      </FilePartOpenerProvider>
    </ScrollView>
  );
};

/**
 * The header's margins and back button. A native header does not hold its
 * trailing side to the screen, so that side is given what they leave.
 */
const HEADER_LEADING_WIDTH = 84;

/**
 * The header while a document is open for editing: whether the edits are
 * stored, and Done, which saves the rest as the document's new version. A
 * long state wraps and shrinks; Done keeps its place.
 */
const EditingStatus = ({
  phase,
  saveState,
  onDone,
}: {
  phase: Exclude<EditingPhase["status"], "viewing">;
  saveState: SaveState;
  onDone: () => void;
}) => {
  const t = useTranslations("document.edit");
  const colors = useAppColors();
  if (phase !== "editing") {
    return <Loader />;
  }
  return (
    <View style={styles.editing}>
      <Text
        adjustsFontSizeToFit
        minimumFontScale={0.85}
        numberOfLines={2}
        style={styles.saveState}
        variant="caption"
      >
        {t(saveState)}
      </Text>
      <Button hitSlop={8} onPress={onDone} size="inline" variant="link">
        <Text style={{ color: colors.text }} variant="headline">
          {t("done")}
        </Text>
      </Button>
    </View>
  );
};

const styles = StyleSheet.create({
  center: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center",
  },
  editing: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    gap: 12,
  },
  saveState: {
    flexShrink: 1,
  },
});

export default DocumentScreen;
