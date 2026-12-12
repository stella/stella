import { useState } from "react";
import type { CSSProperties, ReactElement, ReactNode } from "react";

import { panic } from "better-result";

import { thumbnailPlaceholderOf } from "@stll/api-contract/user-file-url";
import { cn } from "@stll/ui/utils";

import {
  loadsThroughStorageLink,
  useMediaSource,
} from "@/lib/files/api-file-source";
import type { MediaSource, MediaView } from "@/lib/files/api-file-source";

const placeholderStyle = (
  placeholder: string | null | undefined,
): CSSProperties | undefined => {
  const blur = thumbnailPlaceholderOf(placeholder);
  return blur === null
    ? undefined
    : {
        backgroundImage: `url("${blur}")`,
        backgroundPosition: "center",
        backgroundSize: "cover",
      };
};

/** Which matter file field's thumbnail to show, and whether it has one. */
export type MatterFileThumbnailRef = {
  fieldId: string;
  /** The file has a generated preview image. Without one, nothing is
   *  requested and the type icon shows. */
  hasThumbnail: boolean;
  workspaceId: string;
};

const thumbnailSource = ({
  fieldId,
  hasThumbnail,
  workspaceId,
}: MatterFileThumbnailRef): MediaSource | undefined =>
  hasThumbnail
    ? {
        type: "api_file",
        file: { type: "matter_file_thumbnail", workspaceId, fieldId },
      }
    : undefined;

/**
 * A file's thumbnail, asked for once its box nears the viewport. A row that
 * starts pointing at another file tries that file's thumbnail afresh. Only a
 * thumbnail loaded through a storage link watches a box (`watchBox` is then
 * its ref); one loaded from the API URL relies on the image's own lazy
 * loading, so it renders nothing extra.
 */
const useThumbnail = (thumbnail: MatterFileThumbnailRef) => {
  const source = thumbnailSource(thumbnail);
  const [box, setBox] = useState<HTMLSpanElement | null>(null);
  const view = useMediaSource(source, { type: "lazy", element: box });
  return {
    view,
    watchBox: loadsThroughStorageLink(source) ? setBox : undefined,
  };
};

type FileThumbnailProps = MatterFileThumbnailRef & {
  /** The file name; the image's accessible name. */
  alt: string;
  className?: string;
  /** Shown when the file has no thumbnail or the thumbnail fails to load. */
  fallbackIcon: ReactNode;
  /** ThumbHash `data:image/png;base64,...` blur shown until the image paints. */
  placeholder?: string | null;
};

/**
 * A matter file's preview image in a fixed square box: the blur placeholder
 * paints at once behind the image, so the box never changes size or shifts
 * the layout while the thumbnail loads. Without a thumbnail, or when it fails
 * to load, the box shows the file's icon instead.
 */
export const FileThumbnail = ({
  alt,
  className,
  fallbackIcon,
  fieldId,
  hasThumbnail,
  placeholder,
  workspaceId,
}: FileThumbnailProps) => {
  const { view, watchBox } = useThumbnail({
    fieldId,
    hasThumbnail,
    workspaceId,
  });

  return (
    <span
      className={cn(
        "bg-muted relative block aspect-square shrink-0 overflow-hidden rounded-md",
        "outline-foreground/8 outline-1 -outline-offset-1",
        className,
      )}
      data-thumbnail={view.status}
      ref={watchBox}
      style={
        view.status === "unavailable"
          ? undefined
          : placeholderStyle(placeholder)
      }
    >
      <FileThumbnailContent alt={alt} fallbackIcon={fallbackIcon} view={view} />
    </span>
  );
};

const FileThumbnailContent = ({
  alt,
  fallbackIcon,
  view,
}: {
  alt: string;
  fallbackIcon: ReactNode;
  view: MediaView;
}) => {
  switch (view.status) {
    case "ready":
      return (
        <img
          alt={alt}
          className="size-full object-cover"
          decoding="async"
          loading="lazy"
          onError={view.onError}
          src={view.src}
        />
      );
    // The blur behind holds the picture's place until its link arrives.
    case "pending":
      return <span aria-label={alt} className="block size-full" role="img" />;
    case "unavailable":
      return (
        <span
          aria-label={alt}
          className="text-muted-foreground flex size-full items-center justify-center"
          role="img"
        >
          {fallbackIcon}
        </span>
      );
    default:
      view satisfies never;
      return panic("Unhandled file thumbnail view");
  }
};

type FileThumbnailIconProps = MatterFileThumbnailRef & {
  /** The type icon's own size classes (e.g. `size-4 shrink-0`), so the image
   *  takes exactly the box the icon would. */
  className?: string | undefined;
  /** The file-type icon, drawn as-is without a thumbnail or when it fails. */
  fallbackIcon: ReactElement;
};

/**
 * A file's thumbnail at icon size, in the type icon's slot. It sits next to
 * the file name, so it is decorative (empty alt) and the row keeps its
 * accessible name. At this size a blur placeholder reads as noise, so the box
 * is a flat muted square until the image paints.
 */
export const FileThumbnailIcon = ({
  className,
  fallbackIcon,
  fieldId,
  hasThumbnail,
  workspaceId,
}: FileThumbnailIconProps) => {
  const { view, watchBox } = useThumbnail({
    fieldId,
    hasThumbnail,
    workspaceId,
  });
  const iconBox = cn(
    "bg-muted aspect-square rounded-sm object-cover",
    "outline-foreground/8 outline-1 -outline-offset-1",
    className,
  );
  if (watchBox === undefined) {
    return view.status === "ready" ? (
      <img
        alt=""
        className={iconBox}
        decoding="async"
        loading="lazy"
        onError={view.onError}
        src={view.src}
      />
    ) : (
      fallbackIcon
    );
  }
  // One watched box in every state, so it is never replaced while the link
  // loads or after it fails. Once the picture fails the box steps out of the
  // layout (`contents`) and the type icon carries its own classes, as it
  // does without a thumbnail.
  return (
    <span
      className={cn(
        view.status === "unavailable"
          ? "contents"
          : ["block overflow-hidden", iconBox],
      )}
      data-thumbnail={view.status}
      ref={watchBox}
    >
      <FileThumbnailIconContent fallbackIcon={fallbackIcon} view={view} />
    </span>
  );
};

const FileThumbnailIconContent = ({
  fallbackIcon,
  view,
}: {
  fallbackIcon: ReactElement;
  view: MediaView;
}) => {
  switch (view.status) {
    case "ready":
      return (
        <img
          alt=""
          className="size-full object-cover"
          decoding="async"
          onError={view.onError}
          src={view.src}
        />
      );
    case "pending":
      return null;
    case "unavailable":
      return fallbackIcon;
    default:
      view satisfies never;
      return panic("Unhandled file thumbnail icon view");
  }
};
