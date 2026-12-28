import type { SetupCoverContract } from "./setup-cover.shared";
import { SetupHeading } from "./setup-frame";
import { SetupActionButton } from "./setup-screen";

/**
 * The first screen of a narrow surface, such as an add-in's pane: the
 * product at work, then what it is for and the one action that starts it.
 * The picture takes the height the text leaves, so the action stays at the
 * foot of every pane, and it is out of the accessibility tree, as the text
 * under it says the same.
 */
export const SetupCover = ({
  backdrop,
  children,
  header,
  notice,
  picture,
  primary,
  reason,
  title,
}: SetupCoverContract) => (
  <div
    className="relative isolate flex min-h-dvh flex-col"
    data-slot="setup-cover"
  >
    <div aria-hidden="true" className="absolute inset-0 -z-10">
      {backdrop}
    </div>
    <div className="px-6 pt-6">{header}</div>
    <div
      aria-hidden="true"
      className="relative min-h-44 flex-1 overflow-hidden"
      data-slot="setup-stage"
      inert
    >
      <div className="@container absolute inset-0">{picture}</div>
    </div>
    <div className="flex flex-col gap-4 px-6 pt-6 pb-6">
      <SetupHeading reason={notice ?? reason} title={title} />
      <SetupActionButton
        action={primary}
        className="w-full"
        kind="primary"
        size="lg"
      />
      {children}
    </div>
  </div>
);
