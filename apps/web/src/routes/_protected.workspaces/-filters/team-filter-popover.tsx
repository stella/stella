import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { compareByLocale } from "@stll/collation";
import { Button } from "@stll/ui/button";
import { CheckIcon, XIcon } from "@stll/ui/icons";
import { SearchField } from "@stll/ui/search-field";
import { Separator } from "@stll/ui/separator";
import { cn } from "@stll/ui/utils";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import Tooltip from "@/components/tooltip";
import { UserIdentity } from "@/components/user-avatar";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { getDisplayName } from "@/lib/get-display-name";
import type { LeadFilter, Workspace } from "@/lib/workspaces/types";

import { filterTeamMembersBySearch } from "./matters-search.logic";

type TeamFilterPopoverProps = {
  teamValue: string[] | undefined;
  onTeamChange: (value: string[] | undefined) => void;
  leadValue: LeadFilter | undefined;
  onLeadChange: (value: LeadFilter | undefined) => void;
  workspaces: readonly Workspace[];
};

type MemberOption = {
  userId: string;
  userEmail: string;
  userName: string;
  userImage: string | null;
};

export const TeamFilterPopover = ({
  teamValue,
  onTeamChange,
  leadValue,
  onLeadChange,
  workspaces,
}: TeamFilterPopoverProps) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const [search, setSearch] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const query = toSearchQuery(search);

  const members: MemberOption[] = (() => {
    const map = new Map<string, MemberOption>();
    for (const w of workspaces) {
      for (const m of w.members) {
        if (!map.has(m.userId)) {
          map.set(m.userId, {
            userId: m.userId,
            userEmail: m.userEmail,
            userName:
              getDisplayName(m.userName, m.userEmail) ??
              t("common.unknownUser"),
            userImage: m.userImage,
          });
        }
      }
    }
    const compareUserName = compareByLocale(locale);
    return [...map.values()].toSorted((a, b) =>
      compareUserName(a.userName, b.userName),
    );
  })();

  const filtered = filterTeamMembersBySearch(members, query);

  const selectedTeam: Set<string> = teamValue ? new Set(teamValue) : new Set();
  const toggleTeam = (id: string) => {
    const next = new Set(selectedTeam);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    onTeamChange(next.size === 0 ? undefined : [...next]);
  };

  const isLeadAny = leadValue?.type === "any";
  const isLeadNone = leadValue?.type === "none";

  return (
    <div className="flex w-72 flex-col gap-2">
      <section className="flex flex-col gap-1">
        <p className="text-muted-foreground px-2 text-xs font-medium">
          {t("workspaces.filters.team.lead")}
        </p>
        <Button
          aria-pressed={isLeadAny}
          className="justify-between"
          onClick={() => onLeadChange(isLeadAny ? undefined : { type: "any" })}
          size="row"
          variant="ghost"
        >
          <span>{t("workspaces.filters.team.hasLead")}</span>
          {isLeadAny && <CheckIcon className="text-primary size-3.5" />}
        </Button>
        <Button
          aria-pressed={isLeadNone}
          className="justify-between"
          onClick={() =>
            onLeadChange(isLeadNone ? undefined : { type: "none" })
          }
          size="row"
          variant="ghost"
        >
          <span>{t("workspaces.filters.team.noLead")}</span>
          {isLeadNone && <CheckIcon className="text-primary size-3.5" />}
        </Button>
      </section>

      <Separator />

      <section className="flex flex-col gap-1">
        <p className="text-muted-foreground px-2 text-xs font-medium">
          {t("common.members")}
        </p>
        <SearchField
          ref={field}
          aria-label={t("common.searchMembers")}
          clearLabel={t("common.clearSearch")}
          onValueChange={setSearch}
          placeholder={t("common.searchMembers")}
          size="sm"
          value={search}
        />
        <div className="max-h-56 overflow-y-auto">
          {filtered.length === 0 ? (
            <CollectionEmpty
              layout="row"
              search={{ query, field, onClear: () => setSearch("") }}
              filters={null}
              noRecords={t("workspaces.filters.noMatches")}
            />
          ) : (
            filtered.map((m) => {
              const active = selectedTeam.has(m.userId);
              const isLeadUser =
                leadValue?.type === "user" && leadValue.userId === m.userId;
              return (
                <div
                  className="hover:bg-accent flex items-center gap-2 rounded-sm px-1 py-1"
                  key={m.userId}
                >
                  <Button
                    aria-pressed={active}
                    className="flex min-w-0 flex-1"
                    onClick={() => toggleTeam(m.userId)}
                    variant="plain"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <UserIdentity
                        avatarClassName="size-5 shrink-0 text-(length:--avatar-initials-xs)"
                        className="min-w-0 flex-1"
                        image={m.userImage}
                        name={m.userName}
                        nameClassName="text-sm"
                      />
                      {active && (
                        <CheckIcon className="text-primary size-3.5 shrink-0" />
                      )}
                    </span>
                  </Button>
                  <Tooltip
                    content={t("workspaces.filters.team.filterAsLead")}
                    render={
                      // Its label already names the state ("Lead" /
                      // "Set lead"), so no aria-pressed on top of it.
                      <Button
                        className="shrink-0"
                        onClick={() =>
                          onLeadChange(
                            isLeadUser
                              ? undefined
                              : { type: "user", userId: m.userId },
                          )
                        }
                        size="inline"
                        variant="muted"
                      >
                        <span
                          className={cn(
                            "text-3xs px-1.5 py-0.5",
                            isLeadUser && "text-primary",
                          )}
                        >
                          {isLeadUser
                            ? t("workspaces.filters.team.leadActive")
                            : t("workspaces.filters.team.leadInactive")}
                        </span>
                      </Button>
                    }
                  />
                </div>
              );
            })
          )}
        </div>
      </section>

      {(teamValue !== undefined || leadValue !== undefined) && (
        <>
          <Separator />
          <Button
            className="w-full"
            onClick={() => {
              onTeamChange(undefined);
              onLeadChange(undefined);
            }}
            size="xs"
            variant="ghost"
          >
            <XIcon className="size-3.5" />
            {t("workspaces.filters.clear")}
          </Button>
        </>
      )}
    </div>
  );
};
