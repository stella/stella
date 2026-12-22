import { Suspense, use, useState } from "react";
import type { ReactElement } from "react";

import { panic, Result } from "better-result";
import { Alert, Image, StyleSheet, View } from "react-native";
import type { ImageStyle } from "react-native";
import { useTranslations } from "use-intl";

import type { UnscannedContentReason } from "@stll/api-contract/file-scan-warnings";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { ChatAttachmentChip } from "@/components/chat-attachment-chip";
import { DeliveredReader } from "@/components/document-viewer/read-only-pages";
import { ThreadSteps } from "@/components/thread-steps";
import { UnscannedContentMark } from "@/components/unscanned-content-notice";
import { useOpenDeliveredFile } from "@/components/use-open-delivered-file";
import { useSession } from "@/connection/session-provider";
import { XIcon } from "@/icons.gen";
import {
  canOpenFiles,
  type OpenedFile,
  previewOpenedFile,
} from "@/native/document-files";
import {
  attachmentLook,
  type PreviewFit,
  previewFit,
  sentAttachmentControls,
} from "@/state/attachment-preview";
import type { ShownFile } from "@/state/chat-messages";
import { messageLongPressProps } from "@/state/message-long-press";
import {
  USER_FILE_RENDITION,
  type UserFileLinks,
} from "@/state/user-file-image";
import { useUiColors } from "@/theme";

const NONE_UNSCANNED: readonly UnscannedContentReason[] = [];

/**
 * How large a preview card stands: a sent message's file reads at a glance,
 * a composer draft's keeps the bar short.
 */
const PREVIEW_FRAMES = {
  message: { width: 144, height: 112 },
  draft: { width: 56, height: 56 },
} as const;

type PreviewSize = keyof typeof PREVIEW_FRAMES;

type ChipStatus = "idle" | "busy";

/**
 * What a card draws: a file on the phone, or a short-lived storage link. It
 * carries no headers, so no token is ever handed to the image loader.
 */
type CardImage = { readonly uri: string };

/**
 * A file shown as its image, as the web shows a sent file with a thumbnail:
 * the image fills the card, a page taller than the card from its top; the
 * blur `placeholder` shows until it paints; `badge` names a file that is not
 * an image ("PDF"). `image` is null while its address is still being had.
 * `onError` says the image could not be loaded, so the caller shows the chip.
 * `onLongPress` is the message's: the card's own press would otherwise take it.
 */
export const ChatAttachmentPreviewCard = ({
  badge,
  image,
  name,
  onError,
  onLongPress,
  onPress,
  onRemove,
  placeholder,
  size,
  status = "idle",
  unscannedContent = NONE_UNSCANNED,
}: {
  badge: string | null;
  image: CardImage | null;
  name: string;
  onError: () => void;
  onLongPress?: (() => void) | undefined;
  /** Opens the file; a card without it only shows the file. */
  onPress?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
  placeholder: string | undefined;
  size: PreviewSize;
  status?: ChipStatus;
  /** Why some of the file's content was not scanned when it was stored. */
  unscannedContent?: readonly UnscannedContentReason[] | undefined;
}) => {
  const ui = useUiColors();
  const t = useTranslations("chat");
  const shownName = name === "" ? t("attachment") : name;
  const frame = PREVIEW_FRAMES[size];
  // Null until the image has painted; it stays hidden over the blur till then.
  const [fit, setFit] = useState<PreviewFit | null>(null);

  return (
    <View
      className="border-border bg-secondary overflow-hidden rounded-xl border"
      style={frame}
    >
      <View
        accessibilityElementsHidden={onPress !== undefined}
        accessibilityLabel={shownName}
        accessibilityRole="image"
        accessible={onPress === undefined}
        importantForAccessibility={
          onPress === undefined ? "auto" : "no-hide-descendants"
        }
        style={StyleSheet.absoluteFill}
      >
        {placeholder === undefined ? null : (
          <Image
            accessibilityIgnoresInvertColors
            resizeMode="cover"
            source={{ uri: placeholder }}
            style={StyleSheet.absoluteFill}
          />
        )}
        {image === null ? null : (
          <Image
            accessibilityIgnoresInvertColors
            onError={onError}
            onLoad={({ nativeEvent }) => {
              setFit(previewFit({ frame, image: nativeEvent.source }));
            }}
            resizeMode="cover"
            source={image}
            style={fittedStyle(fit)}
          />
        )}
      </View>
      {onPress === undefined ? null : (
        // Over the image, under the corner controls: the card's own press.
        <Button
          accessibilityLabel={shownName}
          onPress={onPress}
          style={StyleSheet.absoluteFill}
          variant="plain"
          {...messageLongPressProps(onLongPress, t("edit.action"))}
        />
      )}
      {badge === null ? null : (
        // The name the card is labelled with already says what kind of file it is.
        <View
          accessibilityElementsHidden
          className="bg-background/90 absolute start-1.5 bottom-1.5 rounded-md px-1.5 py-0.5"
          importantForAccessibility="no-hide-descendants"
        >
          <Text className="text-xs" variant="label">
            {badge}
          </Text>
        </View>
      )}
      {status === "busy" ? (
        <View className="absolute inset-0 items-center justify-center">
          <Loader size="sm" />
        </View>
      ) : null}
      {unscannedContent.length === 0 ? null : (
        <View className="bg-background/90 absolute end-1 bottom-1 rounded-full">
          <UnscannedContentMark name={shownName} reasons={unscannedContent} />
        </View>
      )}
      {onRemove === undefined ? null : (
        <View className="bg-background/90 absolute end-1 top-1 rounded-full">
          <Button
            accessibilityLabel={t("removeAttachment", { name: shownName })}
            className="rounded-full"
            hitSlop={6}
            onPress={onRemove}
            size="icon-xs"
            variant="ghost"
          >
            <XIcon color={ui.mutedForeground} size={14} />
          </Button>
        </View>
      )}
    </View>
  );
};

const fittedStyle = (fit: PreviewFit | null): ImageStyle => {
  if (fit === null) {
    return styles.hidden;
  }
  switch (fit.type) {
    case "cover":
      return styles.fill;
    case "top":
      // As wide as the card at the page's own shape; the card cuts off the rest.
      return { ...styles.top, aspectRatio: fit.aspectRatio };
    default:
      fit satisfies never;
      return panic("Unhandled preview fit");
  }
};

/**
 * A file a sent message carries: its thumbnail as a card when the server
 * made one, its chip otherwise, or when the thumbnail cannot be loaded.
 * Either opens the stored file in the reader or system preview where this build can.
 */
export const SentAttachment = ({
  file,
  onLongPress,
  onRemove,
  status = "idle",
}: {
  file: ShownFile;
  /** The message's long press, which the file's own press would take. */
  onLongPress?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
  status?: ChipStatus;
}) => {
  const thread =
    use(ThreadSteps) ?? panic("A sent file's preview needs its thread");
  const t = useTranslations("chat");
  const opener = useOpenStoredFile(thread.links, file.mimeType);
  // Which file's thumbnail failed; another file shown here tries its own.
  const [failedFileId, setFailedFileId] = useState<string | null>(null);
  const look = attachmentLook({
    failed: file.fileId !== null && file.fileId === failedFileId,
    file,
  });
  const controls = sentAttachmentControls({
    canOpen: canOpenFiles(),
    fileId: file.fileId,
    onMessageLongPress: onLongPress,
    open: (fileId) => {
      opener.open(fileId, file.name === "" ? t("attachment") : file.name);
    },
    opening: opener.opening,
    status,
  });
  const chip = (
    <ChatAttachmentChip
      mimeType={file.mimeType}
      name={file.name}
      onLongPress={controls.onLongPress}
      onPress={controls.onPress}
      onRemove={onRemove}
      status={controls.status}
      unscannedContent={file.unscannedContent}
    />
  );
  switch (look.type) {
    case "chip":
      return (
        <>
          {chip}
          <DeliveredReader {...opener.reader} />
        </>
      );
    case "card": {
      const card = (image: CardImage | null) => (
        <ChatAttachmentPreviewCard
          badge={look.badge}
          image={image}
          name={file.name}
          onError={() => {
            thread.links.forget({
              fileId: look.fileId,
              rendition: USER_FILE_RENDITION.thumbnail,
            });
            setFailedFileId(look.fileId);
          }}
          onLongPress={controls.onLongPress}
          onPress={controls.onPress}
          onRemove={onRemove}
          placeholder={look.placeholder}
          size="message"
          status={controls.status}
          unscannedContent={file.unscannedContent}
        />
      );
      return (
        <>
          <StoredThumbnail
            chip={chip}
            fileId={look.fileId}
            key={look.fileId}
            links={thread.links}
            render={card}
          />
          <DeliveredReader {...opener.reader} />
        </>
      );
    }
    default:
      look satisfies never;
      return panic("Unhandled attachment look");
  }
};

/**
 * Opens a stored chat file in the reader or system preview: its storage link is had
 * through the thread's links, downloaded and shown, one file at a time.
 */
const useOpenStoredFile = (links: UserFileLinks, mimeType: string) => {
  const t = useTranslations("document");
  const showPreview = async (opened: OpenedFile) => {
    const shown = await previewOpenedFile(opened);
    // A preview already open is the one asked for.
    if (Result.isError(shown) && !shown.error.busy) {
      Alert.alert(t("failedTitle"), t("failure.failed"));
    }
  };
  const { opening, open, reader } = useOpenDeliveredFile(showPreview);
  return {
    opening,
    reader,
    open: (fileId: string, fileName: string) => {
      void open(fileId, async () =>
        (
          await links.link({ fileId, rendition: USER_FILE_RENDITION.content })
        ).map((presignedUrl) => ({ presignedUrl, fileName, mimeType })),
      );
    },
  };
};

/**
 * The card for a stored thumbnail, its blur alone until its storage link is
 * had. Keyed by file, so each file asks once.
 */
const StoredThumbnail = ({
  chip,
  fileId,
  links,
  render,
}: {
  chip: ReactElement;
  fileId: string;
  links: UserFileLinks;
  render: (image: CardImage | null) => ReactElement;
}) => {
  const { end } = useSession();
  const thread =
    use(ThreadSteps) ?? panic("A sent file's preview needs its thread");
  // Held above the boundary: a component that suspends before it commits
  // keeps no state, and would ask again on every try.
  const [load] = useState(async () => {
    const link = await links.link({
      fileId,
      rendition: USER_FILE_RENDITION.thumbnail,
    });
    if (Result.isError(link) && link.error._tag === "SignedOutError") {
      end(thread.source);
    }
    return link;
  });
  return (
    <Suspense fallback={render(null)}>
      <ThumbnailLink chip={chip} load={load} render={render} />
    </Suspense>
  );
};

/** The card once its link is had; the chip when it cannot be. */
const ThumbnailLink = ({
  chip,
  load,
  render,
}: {
  chip: ReactElement;
  load: ReturnType<UserFileLinks["link"]>;
  render: (image: CardImage) => ReactElement;
}) => {
  const link = use(load);
  return Result.isError(link) ? chip : render({ uri: link.value });
};

const styles = StyleSheet.create({
  fill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  hidden: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    opacity: 0,
  },
  top: { position: "absolute", top: 0, left: 0, right: 0 },
});
