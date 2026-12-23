import {
  ActivityIcon,
  ClipboardIcon,
  DictateIcon,
  SignatureIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";

import type { DesktopFeature } from "./desktop-features";

/** A feature with an icon of its own: opening documents shows the document
 *  app's mark instead. */
type FeatureWithIcon = Exclude<DesktopFeature, "documents">;

/** Each feature's one icon, wherever the app names it. */
export const FEATURE_ICONS = {
  activity: ActivityIcon,
  clipboard: ClipboardIcon,
  dictation: DictateIcon,
  signing: SignatureIcon,
} as const satisfies Record<FeatureWithIcon, LucideIcon>;

/** A feature's icon at the size a setup row draws it. */
export const FeatureIcon = ({ feature }: { feature: FeatureWithIcon }) => {
  const Icon = FEATURE_ICONS[feature];
  return <Icon className="size-5" />;
};
