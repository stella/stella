import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  ArrowUpDownIcon,
  EllipsisIcon,
  FilterIcon,
  Settings2Icon,
  XIcon,
} from "@stll/ui/icons";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";

import type { ViewLayout } from "@/lib/types";

import { entityViewToolbarActivity } from "./defaults.logic";

export const EntityViewToolbarOverflow = ({
  layout,
  filters,
  sorts,
  settings,
}: EntityViewToolbarOverflowProps) => {
  const t = useTranslations();
  const activity = entityViewToolbarActivity(layout);
  const opener = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<{
    id: "filters" | "sorts" | "settings";
    open: boolean;
  } | null>(null);
  const sections = [
    {
      id: "filters",
      title: t("common.filters"),
      Icon: FilterIcon,
      content: filters,
    },
    {
      id: "sorts",
      title: t("common.sort"),
      Icon: ArrowUpDownIcon,
      content: sorts,
    },
    {
      id: "settings",
      title: t("common.settings"),
      Icon: Settings2Icon,
      content: settings,
    },
  ] as const;
  const section = sections.find(({ id }) => id === panel?.id);

  return (
    <>
      <Menu>
        <MenuTrigger
          aria-label={
            activity === null
              ? t("workspaces.views.viewSettings")
              : t("workspaces.views.viewSettingsActive", { activity })
          }
          render={
            <Button
              className="relative"
              ref={opener}
              size="icon-xs"
              variant="ghost"
            />
          }
        >
          <EllipsisIcon />
          {activity !== null && (
            <span
              aria-hidden
              className="bg-primary absolute end-1 top-1 size-1.5 rounded-full"
              data-slot="view-settings-active-indicator"
            />
          )}
        </MenuTrigger>
        <MenuPopup align="end">
          {sections.map(({ id, title, Icon, content }) =>
            content === null ? null : (
              <MenuItem key={id} onClick={() => setPanel({ id, open: true })}>
                <Icon />
                {title}
              </MenuItem>
            ),
          )}
        </MenuPopup>
      </Menu>
      <Sheet
        open={panel?.open ?? false}
        onOpenChange={(open) => {
          if (!open && panel !== null) {
            setPanel({ id: panel.id, open: false });
          }
        }}
      >
        {section !== undefined && (
          <SheetPopup
            side="block-end"
            showCloseButton={false}
            finalFocus={opener}
          >
            <SheetHeader className="flex-row items-center justify-between">
              <SheetTitle>{section.title}</SheetTitle>
              <SheetClose
                aria-label={t("common.close")}
                render={
                  <Button size="icon-sm" tooltip={false} variant="ghost" />
                }
              >
                <XIcon />
              </SheetClose>
            </SheetHeader>
            <SheetPanel>
              <div className="flex flex-wrap items-center gap-2">
                {section.content}
              </div>
            </SheetPanel>
          </SheetPopup>
        )}
      </Sheet>
    </>
  );
};

type EntityViewToolbarOverflowProps = {
  layout: Pick<ViewLayout, "filters" | "sorts">;
  filters: ReactNode;
  sorts: ReactNode;
  settings: ReactNode;
};
