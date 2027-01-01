import type { ComponentProps } from "react";

import { I18nManager } from "react-native";

import { LEAVES_APP_DRAWING } from "@stll/ui/leaves-app-drawing";

import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  LeavesAppIcon,
} from "@/icons.gen";

type DirectionIconProps = Pick<
  ComponentProps<typeof ChevronRightIcon>,
  "color" | "size"
>;

/**
 * Turns a glyph drawn for left to right around where the app reads from the
 * right. The system mirrors the layout there, not what a glyph shows.
 */
const alongReading = () =>
  I18nManager.isRTL ? { transform: [{ scaleX: -1 }] } : undefined;

/** The mark at the end of a row that opens something. */
export const OnwardIcon = (props: DirectionIconProps) => (
  <ChevronRightIcon {...props} style={alongReading()} />
);

/**
 * The mark of a row that leaves the app: a website in the browser, or the
 * device's own settings. A row that opens a screen here ends in `OnwardIcon`.
 */
export const LeavesAppMark = (props: DirectionIconProps) => (
  <LeavesAppIcon {...LEAVES_APP_DRAWING} {...props} style={alongReading()} />
);

/** The way back within a screen. */
export const BackIcon = (props: DirectionIconProps) => (
  <ArrowLeftIcon {...props} style={alongReading()} />
);

/** The mark of a control that shows what is chosen and opens the choices. */
export const ChoiceIcon = (props: DirectionIconProps) => (
  <ChevronsUpDownIcon {...props} />
);

/** The mark of a folded row that opens in place, among others of its list. */
export const UnfoldIcon = (props: DirectionIconProps) => (
  <ChevronDownIcon {...props} />
);

/** Whether what a heading folds is open: down when it is, onward when not. */
export const DisclosureIcon = ({
  open,
  ...props
}: DirectionIconProps & { open: boolean }) =>
  open ? <ChevronDownIcon {...props} /> : <OnwardIcon {...props} />;
