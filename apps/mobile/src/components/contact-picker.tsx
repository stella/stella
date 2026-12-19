import { useRef, useState, useTransition } from "react";

import { Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { SEARCH_QUERY_MAX_LENGTH } from "@stll/api-contract/limits";
import type { ContactType } from "@stll/api-contract/workspace-contacts";
import { Button } from "@stll/ui/button";
import { ContactMark } from "@stll/ui/contact-mark";
import { useMountEffect } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Text } from "@stll/ui/text";

import { PickerRow } from "@/components/picker-row";
import { writeFailure, WriteFailureNotice } from "@/components/write-failure";
import type { WriteFailure } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { PlusIcon, XIcon } from "@/icons.gen";
import { createPutIntent } from "@/state/api-request";
import { createContact, searchContacts } from "@/state/contacts";
import type { ContactChoice } from "@/state/contacts";
import { SEARCH_DEBOUNCE_MS } from "@/state/search";
import { useUiColors } from "@/theme";

type Found =
  | { readonly status: "idle" }
  | { readonly status: "searching" }
  | { readonly status: "found"; readonly contacts: readonly ContactChoice[] }
  | { readonly status: "failed" };

/**
 * A contact for a matter, such as its client, as the web's contact picker
 * chooses one: the chosen contact with a button to clear it, and a field
 * that finds contacts by name as it is typed. Whatever is typed can also go
 * into the address book as a new person or organization, which is then the
 * one chosen.
 */
export const ContactPicker = ({
  clearLabel,
  disabled,
  onAddingChange,
  onSelect,
  selected,
  source,
}: {
  /** What the button clearing the chosen contact says, such as "Remove client". */
  clearLabel: string;
  disabled: boolean;
  /**
   * Told when a new contact starts and stops going into the address book,
   * so a form holds its own submit until the contact it will use exists.
   */
  onAddingChange: (adding: boolean) => void;
  onSelect: (contact: ContactChoice | null) => void;
  selected: ContactChoice | null;
  source: AccessTokenSource;
}) => {
  const t = useTranslations("matters");
  const ui = useUiColors();
  const { end } = useSession();
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Found>({ status: "idle" });
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [adding, startAdding] = useTransition();
  const [intent] = useState(() => createPutIntent(randomUUID));
  const tickets = useRef(0);
  const pause = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useMountEffect(() => () => {
    clearTimeout(pause.current);
  });

  const search = (text: string) => {
    setQuery(text);
    setFailure(null);
    clearTimeout(pause.current);
    tickets.current += 1;
    const ticket = tickets.current;
    if (text.trim() === "") {
      setFound({ status: "idle" });
      return;
    }
    setFound({ status: "searching" });
    pause.current = setTimeout(() => {
      void (async () => {
        const result = await searchContacts({ fetch, query: text, source });
        // Only the latest search's answer shows.
        if (ticket !== tickets.current) {
          return;
        }
        if (Result.isOk(result)) {
          setFound({ status: "found", contacts: result.value });
          return;
        }
        if (result.error._tag === "SignedOutError") {
          end(source);
          return;
        }
        setFound({ status: "failed" });
      })();
    }, SEARCH_DEBOUNCE_MS);
  };

  const choose = (contact: ContactChoice) => {
    onSelect(contact);
    search("");
  };

  const add = (type: ContactType) => {
    const displayName = query.trim();
    onAddingChange(true);
    startAdding(async () => {
      setFailure(null);
      const created = await createContact({
        displayName,
        fetch,
        intent,
        source,
        type,
      });
      onAddingChange(false);
      if (Result.isOk(created)) {
        choose(created.value);
        return;
      }
      if (created.error._tag === "SignedOutError") {
        end(source);
        return;
      }
      setFailure(writeFailure(created.error));
    });
  };

  const typed = query.trim();
  const busy = disabled || adding;

  return (
    <View className="gap-2">
      {selected === null ? null : (
        <View className="border-border bg-card min-h-11 flex-row items-center gap-3 rounded-xl border px-3 py-2">
          <ContactMark name={selected.displayName} type={selected.type} />
          <Text className="flex-1" numberOfLines={1} variant="rowTitle">
            {selected.displayName}
          </Text>
          <Button
            accessibilityLabel={clearLabel}
            disabled={busy}
            hitSlop={8}
            onPress={() => {
              onSelect(null);
            }}
            size="icon-xs"
            variant="ghost"
          >
            <XIcon color={ui.mutedForeground} size={18} />
          </Button>
        </View>
      )}
      <Input
        accessibilityLabel={t("findClient")}
        autoCapitalize="words"
        autoCorrect={false}
        disabled={busy}
        maxLength={SEARCH_QUERY_MAX_LENGTH}
        onChangeText={search}
        placeholder={t("findClient")}
        type="search"
        value={query}
      />
      {typed === "" ? null : (
        <View className="border-border bg-card rounded-xl border px-3">
          {found.status === "searching" ? (
            <View className="border-border items-start border-b py-3">
              <Loader />
            </View>
          ) : null}
          {found.status === "failed" ? (
            <View className="border-border border-b py-3">
              <Text variant="error">{t("contactsFailed")}</Text>
            </View>
          ) : null}
          {found.status === "found" && found.contacts.length === 0 ? (
            <View className="border-border border-b py-3">
              <Text variant="caption">{t("noContacts")}</Text>
            </View>
          ) : null}
          {found.status === "found"
            ? found.contacts.map((contact) => (
                <PickerRow
                  disabled={busy}
                  key={contact.id}
                  onPress={() => {
                    choose(contact);
                  }}
                  last={false}
                >
                  <ContactMark name={contact.displayName} type={contact.type} />
                  <Text className="flex-1" numberOfLines={1} variant="rowTitle">
                    {contact.displayName}
                  </Text>
                </PickerRow>
              ))
            : null}
          {(["person", "organization"] as const).map((type, index, types) => (
            <PickerRow
              disabled={busy}
              key={type}
              onPress={() => {
                add(type);
              }}
              last={index === types.length - 1}
            >
              <PlusIcon color={ui.foreground} size={18} />
              <Text className="flex-1" numberOfLines={2} variant="rowTitle">
                {type === "person"
                  ? t("addPerson", { name: typed })
                  : t("addOrganization", { name: typed })}
              </Text>
              {adding ? <Loader size="sm" variant="decorative" /> : null}
            </PickerRow>
          ))}
        </View>
      )}
      <WriteFailureNotice failure={failure} message={t("addContactFailed")} />
    </View>
  );
};
