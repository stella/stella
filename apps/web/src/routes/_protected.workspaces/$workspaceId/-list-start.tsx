import { useState } from "react";

import { useTranslations } from "use-intl";

import { LIST_PURPOSES } from "@stll/api-contract/list-purposes";
import type { ListPurpose } from "@stll/api-contract/list-purposes";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { FlutedGlass } from "@stll/ui/fluted-glass";
import { Heading } from "@stll/ui/heading";
import { ChevronRightIcon } from "@stll/ui/icons";
import {
  List,
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { Loader } from "@stll/ui/loader";

import { ListPurposePreview } from "@/routes/_protected.workspaces/$workspaceId/-list-purpose-preview";
import { PURPOSE_ICON } from "@/routes/_protected.workspaces/$workspaceId/-list-purposes.logic";

type ListStartProps = {
  /** The purpose whose list is being made. */
  creating: ListPurpose | null;
  onChoose: (purpose: ListPurpose) => void;
};

/**
 * A new list starts from what it is for. The picture beside the choices shows
 * such a list in use and follows the choice under the pointer or in focus.
 */
export const ListStart = ({ creating, onChoose }: ListStartProps) => {
  const t = useTranslations();
  const [shown, setShown] = useState<ListPurpose>("timeline");
  return (
    <section
      className="mx-auto flex w-full max-w-5xl flex-col justify-center px-6 py-10 lg:min-h-full"
      data-slot="list-start"
    >
      {/* The picture is as tall as the words beside it, so both start and
          end on one line. */}
      <div className="grid grid-cols-1 gap-x-12 gap-y-8 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-6">
          <div className="flex flex-col gap-2">
            <Heading level={2} variant="display">
              {t("workspaces.lists.start.title")}
            </Heading>
            <p className="text-muted-foreground text-sm">
              {t("workspaces.lists.start.description")}
            </p>
          </div>
          <List>
            {LIST_PURPOSES.map((purpose) => {
              const Icon = PURPOSE_ICON[purpose];
              return (
                <ListItem
                  className="relative"
                  key={purpose}
                  onFocus={() => setShown(purpose)}
                  onPointerEnter={() => setShown(purpose)}
                  surface="pressable"
                >
                  <ListItemMedia>
                    <Icon />
                  </ListItemMedia>
                  <ListItemContent>
                    <Button
                      className="static min-w-0 justify-start after:absolute after:inset-0"
                      disabled={creating !== null}
                      disabledReason={t("common.creating")}
                      onClick={() => onChoose(purpose)}
                      variant="plain"
                    >
                      <ListItemTitle>
                        {t(`workspaces.lists.start.${purpose}.title`)}
                      </ListItemTitle>
                    </Button>
                    <ListItemDescription>
                      {t(`workspaces.lists.start.${purpose}.description`)}
                    </ListItemDescription>
                  </ListItemContent>
                  {creating === purpose ? (
                    <Loader label={t("common.creating")} size="sm" />
                  ) : (
                    <DirectionalIcon
                      className="text-muted-foreground size-4"
                      icon={ChevronRightIcon}
                    />
                  )}
                </ListItem>
              );
            })}
          </List>
        </div>
        <div
          aria-hidden="true"
          className="bg-muted relative h-72 overflow-hidden rounded-2xl lg:h-auto"
          inert
        >
          <FlutedGlass variant="heavy" />
          <Badge className="absolute start-4 top-4" tone="media">
            {t("common.emptyScreen.example")}
          </Badge>
          <div className="absolute inset-x-8 top-16">
            <ListPurposePreview purpose={shown} />
          </div>
        </div>
      </div>
    </section>
  );
};
