import { useTranslations } from "use-intl";

import { ListItem, ListItemContent, ListItemDescription } from "@stll/ui/list";

import { MatterRef } from "@/components/matter-ref";
import { Timestamp } from "@/components/timestamp";
import { useFormatter } from "@/i18n/formatting-context";
import {
  PARTY_ROLE_LABEL_KEYS,
  toPartyRole,
} from "@/lib/workspaces/party-roles";
import type { PartyMatter } from "@/routes/_protected.contacts/-components/types";

/** One of the contact's matters: its name, what the contact is on it, and
 *  when it was opened. The whole row opens the matter. */
export const ContactMatterRow = ({
  matter,
}: {
  matter: PartyMatter & { isClient: boolean };
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const roles = [
    ...(matter.isClient ? [t("workspaces.parties.client")] : []),
    ...matter.roles.map((role) =>
      t(PARTY_ROLE_LABEL_KEYS[toPartyRole(role) ?? "other"]),
    ),
  ];

  return (
    <ListItem className="relative" surface="pressable">
      <ListItemContent>
        <MatterRef
          className="text-sm font-medium after:absolute after:inset-0"
          matter={matter}
        />
        <ListItemDescription>
          {format.list(roles, { type: "conjunction" })}
        </ListItemDescription>
      </ListItemContent>
      <Timestamp
        className="text-muted-foreground shrink-0 text-sm"
        format="relative"
        value={matter.createdAt}
      />
    </ListItem>
  );
};
