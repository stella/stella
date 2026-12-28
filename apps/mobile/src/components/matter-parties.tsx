import { startTransition, Suspense, use, useState } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { Alert, View } from "react-native";
import { useTranslations } from "use-intl";

import { WORKSPACE_CONTACT_ROLES } from "@stll/api-contract/workspace-contacts";
import type { WorkspaceContactRole } from "@stll/api-contract/workspace-contacts";
import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { ContactPicker } from "@/components/contact-picker";
import { useDetailTextAlign } from "@/components/detail-field-row";
import { useMatterWrite } from "@/components/use-matter-write";
import { WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { PlusIcon, XIcon } from "@/icons.gen";
import { createPutIntent } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import type { ContactChoice } from "@/state/contacts";
import {
  addMatterParty,
  listMatterParties,
  removeMatterParty,
} from "@/state/matter-detail";
import type { MatterParty } from "@/state/matter-detail";
import { useUiColors } from "@/theme";

type PartiesLoad = Promise<Result<MatterParty[], ApiError>>;

/**
 * The matter's other parties, as the web's matter info lists them: each
 * contact in its role, with a party to add from the address book, or added
 * to it on the spot, in a role chosen for it.
 */
export const MatterParties = ({
  disabled,
  matterId,
  source,
}: {
  /** An archived matter shows its parties without changing them. */
  disabled: boolean;
  matterId: string;
  source: AccessTokenSource;
}) => {
  const load = async () => await listMatterParties({ fetch, matterId, source });
  const [parties, setParties] = useState<PartiesLoad>(load);

  return (
    <Suspense fallback={<Loader />}>
      <LoadedParties
        disabled={disabled}
        matterId={matterId}
        onChanged={() => {
          startTransition(() => {
            setParties(load());
          });
        }}
        parties={parties}
        source={source}
      />
    </Suspense>
  );
};

const LoadedParties = ({
  disabled,
  matterId,
  onChanged,
  parties,
  source,
}: {
  disabled: boolean;
  matterId: string;
  onChanged: () => void;
  parties: PartiesLoad;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matterInfo");
  const ui = useUiColors();
  const textAlign = useDetailTextAlign();
  const { end } = useSession();
  const { failure, failureRow, saving, write } = useMatterWrite(source);
  const [adding, setAdding] = useState(false);
  // A party being added to the address book is not chosen yet.
  const [addingContact, setAddingContact] = useState(false);
  const [contact, setContact] = useState<ContactChoice | null>(null);
  const [role, setRole] = useState<WorkspaceContactRole | null>(null);
  const [intent] = useState(() => createPutIntent(randomUUID));
  const loaded = use(parties);

  if (Result.isError(loaded)) {
    if (loaded.error._tag === "SignedOutError") {
      end(source);
      return null;
    }
    return <Text variant="error">{t("partiesFailed")}</Text>;
  }
  const listed = loaded.value;
  const busy = disabled || saving || addingContact;

  const close = () => {
    setAdding(false);
    setContact(null);
    setRole(null);
    intent.reset();
  };

  const add = () => {
    if (contact === null || role === null) {
      return;
    }
    write(
      async () =>
        await addMatterParty({
          contactId: contact.id,
          fetch,
          matterId,
          intent,
          role,
          source,
        }),
      () => {
        close();
        onChanged();
      },
    );
  };

  const remove = (party: MatterParty) => {
    Alert.alert(
      t("removeParty"),
      t("removePartyMessage", { name: party.contact.displayName }),
      [
        { style: "cancel", text: t("cancel") },
        {
          onPress: () => {
            write(
              async () =>
                await removeMatterParty({
                  fetch,
                  matterId,
                  partyId: party.id,
                  source,
                }),
              onChanged,
              party.id,
            );
          },
          style: "destructive",
          text: t("remove"),
        },
      ],
    );
  };

  return (
    <View className="gap-2">
      <View className="flex-row items-center justify-between">
        <Text variant="rowTitle">{t("parties")}</Text>
        {adding || disabled ? null : (
          <Button
            variant="plain"
            className="size-11 items-end justify-center"
            accessibilityLabel={t("addParty")}
            disabled={busy}
            onPress={() => setAdding(true)}
          >
            <PlusIcon size={19} color={ui.mutedForeground} />
          </Button>
        )}
      </View>
      {failureRow === null ? (
        <WriteFailureNotice failure={failure} message={t("saveFailed")} />
      ) : null}
      {adding && !disabled ? (
        <View className="gap-3">
          <ContactPicker
            clearLabel={t("removeParty")}
            disabled={busy}
            onAddingChange={setAddingContact}
            onSelect={(picked) => {
              setContact(picked);
            }}
            selected={contact}
            source={source}
          />
          <View className="flex-row flex-wrap gap-2">
            {WORKSPACE_CONTACT_ROLES.map((choice) => (
              <RoleChip
                disabled={busy}
                key={choice}
                label={t(`role.${choice}`)}
                onPress={() => {
                  setRole(choice);
                }}
                selected={role === choice}
              />
            ))}
          </View>
          <View className="flex-row gap-2">
            <Button
              className="flex-1"
              disabled={busy}
              onPress={close}
              variant="outline"
            >
              {t("cancel")}
            </Button>
            <Button
              className="flex-1"
              disabled={busy || contact === null || role === null}
              loading={saving}
              onPress={add}
            >
              {t("addParty")}
            </Button>
          </View>
        </View>
      ) : null}
      {listed.length === 0 ? (
        <View className="px-1">
          <Text variant="caption">{t("noParties")}</Text>
        </View>
      ) : (
        <View>
          {listed.map((party, index) => (
            <View key={party.id}>
              <View
                className={`min-h-11 flex-row items-center gap-3 py-2 ${
                  index === listed.length - 1 ? "" : "border-border border-b"
                }`}
              >
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text style={{ textAlign }} variant="rowTitle">
                    {party.contact.displayName}
                  </Text>
                  <Text variant="caption">{t(`role.${party.role}`)}</Text>
                </View>
                {disabled ? null : (
                  <Button
                    accessibilityLabel={t("removeParty")}
                    accessibilityValue={{ text: party.contact.displayName }}
                    disabled={busy}
                    onPress={() => {
                      remove(party);
                    }}
                    className="size-11 items-end justify-center"
                    variant="plain"
                  >
                    <XIcon color={ui.mutedForeground} size={18} />
                  </Button>
                )}
              </View>
              {failureRow === party.id ? (
                <WriteFailureNotice
                  failure={failure}
                  message={t("saveFailed")}
                />
              ) : null}
            </View>
          ))}
        </View>
      )}
    </View>
  );
};

/** A party role to choose, filled while it is the chosen one. */
const RoleChip = ({
  disabled,
  label,
  onPress,
  selected,
}: {
  disabled: boolean;
  label: string;
  onPress: () => void;
  selected: boolean;
}) => (
  <Button
    accessibilityRole="radio"
    accessibilityState={{ selected }}
    disabled={disabled}
    onPress={onPress}
    size="chip"
    variant={selected ? "default" : "outline"}
  >
    {label}
  </Button>
);
