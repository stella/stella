import { useState } from "react";

import { useTranslations } from "use-intl";

import {
  MCP_HTTP_PATH,
  type VerifiedOAuthClientBrand,
} from "@stll/api-contract";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { AppWindowIcon } from "@stll/ui/icons";
import { ItemRow, type RowMedia } from "@stll/ui/rows";
import { cn } from "@stll/ui/utils";

import { CopyControl } from "@/components/copy-control";
import { VerifiedClientMark } from "@/components/oauth-consent/verified-client-mark";
import { externalApiOrigin } from "@/lib/api-origins";
import {
  GUIDE_ANCHOR,
  GUIDE_URL,
  guideInstructions,
} from "@/routes/_protected.settings/-components/assistant-setup";

import { type Assistant, assistantName } from "./app-list.logic";

const appMedia = (brand: VerifiedOAuthClientBrand | null): RowMedia =>
  brand === null
    ? { type: "icon", icon: AppWindowIcon }
    : {
        type: "mark",
        icon: ({ className }) => (
          <VerifiedClientMark
            brand={brand}
            className={cn("size-4", className)}
          />
        ),
      };

export const AssistantRow = ({
  brand,
  restricted,
  actionOnly = false,
}: {
  brand: Assistant;
  restricted: boolean;
  actionOnly?: boolean;
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const name = assistantName(brand);
  const developer = brand === "claude_code" || brand === "codex";
  const manual =
    brand === "claude" ? GUIDE_ANCHOR.claude : GUIDE_ANCHOR.generic;
  const guide = developer ? GUIDE_ANCHOR.agent : manual;
  const mcpUrl = `${externalApiOrigin().replace(/\/$/u, "")}${MCP_HTTP_PATH}`;
  if (restricted) {
    return actionOnly ? null : <ItemRow title={name} media={appMedia(brand)} />;
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {actionOnly ? (
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          {t("common.connect")}
        </Button>
      ) : (
        <ItemRow
          title={name}
          media={appMedia(brand)}
          actions={[
            {
              kind: "button",
              label: t("common.connect"),
              onPress: () => setOpen(true),
            },
          ]}
        />
      )}
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{name}</DialogTitle>
          <DialogDescription>
            {developer
              ? t("agentSetup.pasteHint")
              : t("agentSetup.addressLabel")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {developer && (
            <CopyControl
              text={t("agentSetup.instructions", guideInstructions(mcpUrl))}
              label={t("agentSetup.copy")}
            />
          )}
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 text-sm wrap-anywhere" dir="ltr">
              {mcpUrl}
            </code>
            <CopyControl text={mcpUrl} size="sm" />
          </div>
        </DialogPanel>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.close")}
              </DialogClose>
            }
            main={
              <Button
                render={
                  <a
                    href={sanitizeHref(`${GUIDE_URL}${guide}`)}
                    rel="noreferrer"
                    target="_blank"
                  />
                }
              >
                {t("agentSetup.openGuide", { assistant: name })}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
