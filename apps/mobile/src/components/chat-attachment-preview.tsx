import { Suspense, use, useState } from "react";
import type { ReactElement } from "react";

import { panic, Result } from "better-result";
import { Image, StyleSheet, View } from "react-native";
import type { ImageStyle, ImageURISource } from "react-native";
import { useTranslations } from "use-intl";

import type { UnscannedContentReason } from "@stll/api-contract/file-scan-warnings";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { ChatAttachmentChip } from "@/components/chat-attachment-chip";
import { ThreadSteps } from "@/components/thread-steps";
import { UnscannedContentMark } from "@/components/unscanned-content-notice";
import { useSession } from "@/connection/session-provider";
import { XIcon } from "@/icons.gen";
import {
  attachmentLook,
  type PreviewFit,
  previewFit,
} from "@/state/attachment-preview";
import type { ShownFile } from "@/state/chat-messages";
import { USER_FILE_IMAGE, userFileImageSource } from "@/state/user-file-image";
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
 * A file shown as its image, as the web shows a sent file with a thumbnail:
 * the image fills the card, a page taller than the card from its top; the
 * blur `placeholder` shows until it paints; `badge` names a file that is not
 * an image ("PDF"). `image` is null while its address is still being had.
 * `onError` says the image could not be loaded, so the caller shows the chip.
 */
export const ChatAttachmentPreviewCard = ({
  badge,
  image,
  name,
  onError,
  onRemove,
  placeholder,
  size,
  status = "idle",
  unscannedContent = NONE_UNSCANNED,
}: {
  badge: string | null;
  image: ImageURISource | null;
  name: string;
  onError: () => void;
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
        accessibilityLabel={shownName}
        accessibilityRole="image"
        accessible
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
 */
export const SentAttachment = ({
  file,
  onRemove,
  status = "idle",
}: {
  file: ShownFile;
  onRemove?: (() => void) | undefined;
  status?: ChipStatus;
}) => {
  // Which file's thumbnail failed; another file shown here tries its own.
  const [failedFileId, setFailedFileId] = useState<string | null>(null);
  const look = attachmentLook({
    failed:
      file.preview.type === "thumbnail" && file.preview.fileId === failedFileId,
    file,
  });
  const chip = (
    <ChatAttachmentChip
      mimeType={file.mimeType}
      name={file.name}
      onRemove={onRemove}
      status={status}
      unscannedContent={file.unscannedContent}
    />
  );
  switch (look.type) {
    case "chip":
      return chip;
    case "card": {
      const card = (image: ImageURISource | null) => (
        <ChatAttachmentPreviewCard
          badge={look.badge}
          image={image}
          name={file.name}
          onError={() => {
            setFailedFileId(look.fileId);
          }}
          onRemove={onRemove}
          placeholder={look.placeholder}
          size="message"
          status={status}
          unscannedContent={file.unscannedContent}
        />
      );
      return (
        <StoredThumbnail
          chip={chip}
          fileId={look.fileId}
          key={look.fileId}
          render={card}
        />
      );
    }
    default:
      look satisfies never;
      return panic("Unhandled attachment look");
  }
};

/**
 * The card for a stored thumbnail, its blur alone until the address and the
 * token it takes are had. Keyed by file, so each file asks once.
 */
const StoredThumbnail = ({
  chip,
  fileId,
  render,
}: {
  chip: ReactElement;
  fileId: string;
  render: (image: ImageURISource | null) => ReactElement;
}) => {
  const thread =
    use(ThreadSteps) ?? panic("A sent file's preview needs its thread");
  const { end } = useSession();
  // Held above the boundary: a component that suspends before it commits
  // keeps no state, and would ask again on every try.
  const [load] = useState(async () => {
    const loaded = await userFileImageSource({
      fileId,
      image: USER_FILE_IMAGE.thumbnail,
      source: thread.source,
    });
    if (Result.isError(loaded) && loaded.error._tag === "SignedOutError") {
      end(thread.source);
    }
    return loaded;
  });
  return (
    <Suspense fallback={render(null)}>
      <ThumbnailSource chip={chip} load={load} render={render} />
    </Suspense>
  );
};

/** The card once its address is had; the chip when it cannot be. */
const ThumbnailSource = ({
  chip,
  load,
  render,
}: {
  chip: ReactElement;
  load: ReturnType<typeof userFileImageSource>;
  render: (image: ImageURISource) => ReactElement;
}) => {
  const loaded = use(load);
  return Result.isError(loaded) ? chip : render(loaded.value);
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
