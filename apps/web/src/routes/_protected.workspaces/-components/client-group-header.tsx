import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ChevronRightIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import Tooltip from "@/components/tooltip";
import { useFormatter } from "@/i18n/formatting-context";
import type { WorkspaceGroup } from "@/lib/workspaces/types";
import {
  CLIENT_GROUP_BAND_CLASS,
  CLIENT_GROUP_COUNT_CLASS,
} from "@/routes/_protected.workspaces/-components/client-group-section.pending";

type ClientGroupHeaderProps = {
  group: WorkspaceGroup;
  personalLabel: string;
  collapsed: boolean;
  onToggle: () => void;
  /** The id of the element holding the group's matters, which the toggle
   *  shows and hides. */
  contentId: string;
  table?: boolean;
};

export const ClientGroupHeader = ({
  group,
  personalLabel,
  collapsed,
  onToggle,
  contentId,
  table = false,
}: ClientGroupHeaderProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const groupName =
    group.type === "personal" ? personalLabel : group.clientName;
  // The toggle says what it does, so it never shares the client link's name.
  const toggleLabel = t(
    collapsed ? "common.outlineExpand" : "common.outlineCollapse",
    { entry: groupName },
  );
  const matterCount = group.workspaces.length;

  return (
    <div
      className="sticky top-0 z-10 col-span-full flex"
      data-group-id={group.groupId}
    >
      {/* The sticky band the matters scroll under. The toggle and the client
          link are siblings: the toggle's hit area stretches over the band
          (its ::after), and the link sits above it. */}
      <div
        className={cn(
          CLIENT_GROUP_BAND_CLASS,
          "relative",
          table && "border-b-0",
        )}
      >
        <Button
          aria-controls={contentId}
          aria-expanded={!collapsed}
          aria-label={toggleLabel}
          className="static flex shrink-0 after:absolute after:inset-0"
          onClick={onToggle}
          tooltip={toggleLabel}
          variant="plain"
        >
          <DirectionalIcon
            className={cn(
              "text-muted-foreground size-3.5 shrink-0 transition-transform",
              !collapsed && "rotate-90",
            )}
            flip={collapsed}
            icon={ChevronRightIcon}
          />
        </Button>
        <Heading className="min-w-0 wrap-anywhere" level={3} variant="label">
          {group.type === "personal" ? (
            <span>{personalLabel}</span>
          ) : (
            <Link
              className="relative z-10 hover:underline"
              params={{ contactId: group.clientId }}
              to="/contacts/$contactId"
            >
              <BidiText>{group.clientName}</BidiText>
            </Link>
          )}
        </Heading>
        <span className={CLIENT_GROUP_COUNT_CLASS}>
          {format.number(matterCount)}
        </span>
        {group.type === "client" && group.responsibleAttorneyName && (
          <>
            <span className="text-muted-foreground">·</span>
            <Tooltip
              content={t("contacts.attorneys.responsible")}
              render={<span className="relative" />}
            >
              <span className="sr-only">
                {t("contacts.attorneys.responsible")}{" "}
              </span>
              <BidiText as="span" className="text-muted-foreground text-xs">
                {group.responsibleAttorneyName}
              </BidiText>
            </Tooltip>
          </>
        )}
      </div>
    </div>
  );
};
