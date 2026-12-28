import type { ReactNode } from "react";

import { useParams } from "@tanstack/react-router";

import type { ContactType } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { PlusIcon } from "@stll/ui/icons";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { cachedContactSummary } from "@/lib/contacts/cached-contact.logic";
import type { CachedContactSummary } from "@/lib/contacts/cached-contact.logic";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";
import {
  DetailSection,
  DetailSectionSkeleton,
} from "@/routes/_protected.contacts/-components/detail-section.pending";

/** A field of a contact's identity section. */
type ContactIdentityField = {
  field:
    | "displayName"
    | "prefix"
    | "firstName"
    | "middleName"
    | "lastName"
    | "suffix"
    | "organizationName";
  labelKey: PendingTextKey;
};

/** The identity rows, in the page's order, for each type. */
export const CONTACT_IDENTITY_FIELDS: Record<
  ContactType,
  readonly ContactIdentityField[]
> = {
  person: [
    { field: "displayName", labelKey: "common.displayName" },
    { field: "prefix", labelKey: "contacts.fields.prefix" },
    { field: "firstName", labelKey: "contacts.fields.firstName" },
    { field: "middleName", labelKey: "contacts.fields.middleName" },
    { field: "lastName", labelKey: "contacts.fields.lastName" },
    { field: "suffix", labelKey: "contacts.fields.suffix" },
  ],
  organization: [
    { field: "displayName", labelKey: "common.displayName" },
    { field: "organizationName", labelKey: "common.organizationName" },
  ],
};

/** The contact's type, under its name. */
export const CONTACT_TYPE_LABEL_KEYS = {
  person: "contacts.type.person",
  organization: "contacts.type.organization",
} as const satisfies Record<ContactType, PendingTextKey>;

/** The contact page's frame: the header, what the firm does for the contact,
 *  then the contact on record, beside it once there is room for both. */
export const ContactDetailShell = ({
  header,
  record,
  work,
}: {
  header: ReactNode;
  record: ReactNode;
  work: ReactNode;
}) => (
  <div className="@container/contact flex min-h-0 flex-1 flex-col gap-8 overflow-y-auto px-4 py-6 sm:px-8 sm:py-8">
    {header}
    <div className="grid min-w-0 grid-cols-1 gap-8 @4xl/contact:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-8">{work}</div>
      <div className="flex min-w-0 flex-col gap-8">{record}</div>
    </div>
  </div>
);

/**
 * The header row: the mark, the name with its type under it, then the
 * actions, which wrap under the name on a narrow screen instead of running
 * off the edge (the breadcrumb already leads back to the list).
 */
export const ContactDetailHeader = ({
  actions,
  icon,
  kind,
  name,
}: {
  actions: ReactNode;
  icon: ReactNode;
  kind: ReactNode;
  name: ReactNode;
}) => (
  <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
    <div className="flex min-w-0 flex-1 basis-72 items-center gap-3">
      {icon}
      <div className="min-w-0">
        <Heading level={1} variant="title">
          {name}
        </Heading>
        <p className="text-muted-foreground text-sm">{kind}</p>
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-2">{actions}</div>
  </div>
);

/** "New matter" in the header: its button and its content. */
export const NEW_MATTER_BUTTON = { size: "sm", variant: "default" } as const;
export const NewMatterButtonContent = ({ label }: { label: ReactNode }) => (
  <>
    <PlusIcon className="size-4" />
    {label}
  </>
);

/** The matters and the notes before the read. */
const ContactWorkPending = () => (
  <>
    <DetailSection
      surface="bare"
      title={<PendingText barClassName="w-16" id="common.matters" />}
    >
      <List>
        {[0, 1].map((index) => (
          <ListItemSkeleton index={index} key={index} trailing="text" />
        ))}
      </List>
    </DetailSection>
    <DetailSection
      surface="bare"
      title={<PendingText barClassName="w-12" id="common.notes" />}
    >
      <Skeleton className="ms-1 h-5 w-32" />
    </DetailSection>
  </>
);

/** The two sections every contact shows. What else the record holds only the
 *  read says, so its rows are bars and its other sections join after it. */
const ContactRecordPending = () => (
  <>
    <DetailSectionSkeleton rowCount={2} title="contacts.communication.title" />
    <DetailSectionSkeleton rowCount={3} title="common.details" />
  </>
);

const ContactDetailHeaderPending = ({
  canCreateMatter,
  summary,
}: {
  canCreateMatter: boolean;
  summary: CachedContactSummary | null;
}) => (
  <ContactDetailHeader
    actions={
      // The invoice composer shows only for a client with active matters,
      // which only the contact's read says, and the menu's entries need
      // grants a cached role may not show: both join once it loads, before
      // the button that ends the row.
      canCreateMatter && (
        <ButtonFace
          size={NEW_MATTER_BUTTON.size}
          variant={NEW_MATTER_BUTTON.variant}
        >
          <NewMatterButtonContent
            label={<PendingText barClassName="w-20" id="common.newMatter" />}
          />
        </ButtonFace>
      )
    }
    icon={
      <Skeleton
        className={cn(
          "size-10 shrink-0",
          summary?.type === "person" ? "rounded-full" : "rounded-md",
        )}
      />
    }
    kind={
      summary === null ? (
        <FaceLabelPending className="w-20" />
      ) : (
        <PendingText
          barClassName="w-20"
          id={CONTACT_TYPE_LABEL_KEYS[summary.type]}
        />
      )
    }
    name={
      summary === null ? (
        <FaceLabelPending className="w-48" />
      ) : (
        <BidiText>{summary.displayName}</BidiText>
      )
    }
  />
);

/**
 * A contact's page before its read: the header names the contact where the
 * cache already knows it (a contacts list, an earlier visit), with bars for a
 * contact it has not seen.
 */
const ContactDetailPendingView = () => {
  const contactId = useParams({
    strict: false,
    select: (params) => params.contactId,
  });
  const cache = usePendingCache();
  const summary =
    cache === null || contactId === undefined
      ? null
      : cachedContactSummary(cache, contactId);
  return (
    <ContactDetailShell
      header={
        <ContactDetailHeaderPending
          canCreateMatter={
            cache !== null && cachedRoleGrants(cache, { workspace: ["create"] })
          }
          summary={summary}
        />
      }
      record={<ContactRecordPending />}
      work={<ContactWorkPending />}
    />
  );
};

export const ContactDetailPending = framePendingView(ContactDetailPendingView);
