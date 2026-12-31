import type { ReactNode } from "react";

import type { ContactType } from "@stll/api-contract";
import { ButtonFace, InputFace } from "@stll/ui/control-face";
import {
  DownloadIcon,
  EllipsisVerticalIcon,
  PlusIcon,
  UploadIcon,
} from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import {
  Table,
  TableBody,
  TableCellFace,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table-shell";
import { cn } from "@stll/ui/utils";
import {
  ResponsiveActionToolbar,
  ResponsiveActionToolbarItem,
} from "@stll/workspace-ui/responsive-action-toolbar";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

export type ContactFilter = "all" | ContactType;

export type ContactColumnId =
  "select" | "icon" | "name" | "email" | "phone" | "matters" | "actions";

/** How a column's cell looks while its rows load. */
type ContactSkeletonShape = "box" | "count" | "bar" | "action";

/**
 * One column of the contacts table, as data: its id, its heading and how its
 * placeholder looks. The page builds its cells off the same list, so the
 * loaded table, its loading rows and this pending view cannot drift.
 */
export type ContactColumn = {
  id: ContactColumnId;
  label:
    | "common.name"
    | "common.email"
    | "contacts.columns.phone"
    | "common.matters"
    | null;
  skeleton: ContactSkeletonShape;
};

export const CONTACT_COLUMNS: readonly ContactColumn[] = [
  { id: "select", label: null, skeleton: "box" },
  { id: "icon", label: null, skeleton: "box" },
  { id: "name", label: "common.name", skeleton: "bar" },
  { id: "email", label: "common.email", skeleton: "bar" },
  { id: "phone", label: "contacts.columns.phone", skeleton: "bar" },
  { id: "matters", label: "common.matters", skeleton: "count" },
  { id: "actions", label: null, skeleton: "action" },
];

/** A phone's row has room for the name; the contact's page has the rest. */
export const contactColumnClass = (columnId: string) => {
  switch (columnId) {
    case "name":
      // Takes the room there is, and shortens a longer name to it.
      return "max-md:w-full max-md:max-w-0";
    case "email":
    case "phone":
    case "matters":
      return "max-md:hidden";
    default:
      return undefined;
  }
};

/** Rows held open while the contacts load. */
const SKELETON_ROW_COUNT = 8;

/** The contacts page's frame: a scrolling column of toolbar and table. */
export const ContactsShell = ({
  children,
  selection,
}: {
  children: ReactNode;
  selection?: ReactNode;
}) => (
  <div className="relative flex min-h-0 flex-1 flex-col">
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4",
        Boolean(selection) && "pb-24",
      )}
    >
      {children}
    </div>
    {selection}
  </div>
);

/** The toolbar's three slots: search, the type filters and the actions. */
export const ContactsToolbar = ({
  search,
  filters,
  actions,
}: {
  search: ReactNode;
  filters: ReactNode;
  actions: ReactNode;
}) => (
  <ResponsiveActionToolbar>
    <ResponsiveActionToolbarItem slot="primary">
      {search}
    </ResponsiveActionToolbarItem>
    <ResponsiveActionToolbarItem slot="secondary">
      <div className="flex flex-wrap gap-1">{filters}</div>
    </ResponsiveActionToolbarItem>
    <ResponsiveActionToolbarItem slot="action">
      <div className="flex gap-1">{actions}</div>
    </ResponsiveActionToolbarItem>
  </ResponsiveActionToolbar>
);

/** The search field's width in the toolbar, as the page's field sets it. */
export const CONTACTS_SEARCH_CLASS = "sm:max-w-sm";

/** The type filters, in their order, with the words each one reads. */
export const CONTACT_FILTERS = [
  { filter: "all", labelKey: "common.all" },
  { filter: "person", labelKey: "contacts.filterPersons" },
  { filter: "organization", labelKey: "common.organizations" },
] as const satisfies readonly {
  filter: ContactFilter;
  labelKey: PendingTextKey;
}[];

export const CONTACTS_TOOLBAR_BUTTON_SIZE = "sm";
export const CONTACTS_TRANSFER_VARIANT = "ghost";

export const contactFilterButton = (active: boolean) =>
  ({
    size: CONTACTS_TOOLBAR_BUTTON_SIZE,
    variant: active ? "secondary" : "muted",
  }) as const;

/** A toolbar action's content: its icon, with the label beside it from `sm`
 *  up. */
export const ContactsToolbarButtonContent = ({
  icon,
  label,
}: {
  icon: ReactNode;
  label: ReactNode;
}) => (
  <>
    {icon}
    <span className="hidden sm:inline">{label}</span>
  </>
);

const ContactColumnLabel = ({ column }: { column: ContactColumn }) => {
  if (column.label === null) {
    return null;
  }
  const label = <PendingText barClassName="w-14" id={column.label} />;
  return column.id === "matters" ? (
    <div className="text-center">{label}</div>
  ) : (
    label
  );
};

/** The table with its header row; the body is the caller's. */
export const ContactsTableFrame = ({
  columns,
  children,
}: {
  columns: readonly ContactColumn[];
  children: ReactNode;
}) => (
  <Table>
    <TableHeader>
      <TableRow>
        {columns.map((column) => (
          <TableHead
            key={column.id}
            className={cn(
              contactColumnClass(column.id),
              column.id === "matters" && "w-24",
            )}
          >
            <ContactColumnLabel column={column} />
          </TableHead>
        ))}
      </TableRow>
    </TableHeader>
    <TableBody>{children}</TableBody>
  </Table>
);

const CONTACT_SKELETON_CELLS = {
  box: <Skeleton className="size-4 rounded-sm" />,
  count: <Skeleton className="mx-auto h-4 w-6" />,
  bar: <Skeleton className="h-4 w-3/5" />,
  // The row's actions trigger, which the loaded row keeps hidden until the
  // pointer is over it: its box sets the row's height, so it stays here,
  // hidden the same way.
  action: (
    <span className="invisible flex justify-end">
      <ButtonFace size="icon-xs" variant="ghost">
        <EllipsisVerticalIcon />
      </ButtonFace>
    </span>
  ),
} as const satisfies Record<ContactSkeletonShape, ReactNode>;

/** Loading rows, one placeholder cell per column, in the columns' order. */
export const ContactsSkeletonRows = ({
  columns,
}: {
  columns: readonly ContactColumn[];
}) =>
  Array.from({ length: SKELETON_ROW_COUNT }, (_, row) => (
    <TableRow aria-hidden="true" key={row}>
      {columns.map((column) => (
        <TableCellFace
          className={cn(contactColumnClass(column.id))}
          key={column.id}
        >
          {CONTACT_SKELETON_CELLS[column.skeleton]}
        </TableCellFace>
      ))}
    </TableRow>
  ));

const ContactsToolbarActionFace = ({
  icon,
  labelKey,
  variant,
}: {
  icon: ReactNode;
  labelKey: PendingTextKey;
  variant: "default" | typeof CONTACTS_TRANSFER_VARIANT;
}) => (
  <ButtonFace size={CONTACTS_TOOLBAR_BUTTON_SIZE} variant={variant}>
    <ContactsToolbarButtonContent
      icon={icon}
      label={<PendingText barClassName="w-16" id={labelKey} />}
    />
  </ButtonFace>
);

/**
 * The toolbar before the page has loaded: the search field, the type filters
 * with "All" chosen and the actions the cached role gets, in their boxes and
 * order, unavailable.
 */
const ContactsToolbarFace = ({
  canCreateContact,
}: {
  canCreateContact: boolean;
}) => (
  <ContactsToolbar
    actions={
      <>
        {canCreateContact && (
          <ContactsToolbarActionFace
            icon={<UploadIcon />}
            labelKey="common.import"
            variant={CONTACTS_TRANSFER_VARIANT}
          />
        )}
        <ContactsToolbarActionFace
          icon={<DownloadIcon />}
          labelKey="workspaces.views.exportCsv"
          variant={CONTACTS_TRANSFER_VARIANT}
        />
        {canCreateContact && (
          <ContactsToolbarActionFace
            icon={<PlusIcon />}
            labelKey="contacts.newContact"
            variant="default"
          />
        )}
      </>
    }
    filters={CONTACT_FILTERS.map(({ filter, labelKey }) => {
      const button = contactFilterButton(filter === "all");
      return (
        <ButtonFace key={filter} size={button.size} variant={button.variant}>
          <PendingText barClassName="w-12" id={labelKey} />
        </ButtonFace>
      );
    })}
    search={
      <InputFace
        size={CONTACTS_TOOLBAR_BUTTON_SIZE}
        className={CONTACTS_SEARCH_CLASS}
        fieldClassName="max-sm:h-11"
      >
        <PendingText barClassName="w-32" id="contacts.search" />
      </InputFace>
    }
  />
);

/**
 * The contacts page while its first page of contacts loads: the chrome the
 * cached role gets (selection for export, import and new
 * contact for those who may create), all inert until the page is there.
 */
const ContactsPendingView = () => {
  const cache = usePendingCache();
  const canCreateContact =
    cache !== null && cachedRoleGrants(cache, { contact: ["create"] });
  return (
    <ContactsShell>
      <ContactsToolbarFace canCreateContact={canCreateContact} />
      <ContactsTableFrame columns={CONTACT_COLUMNS}>
        <ContactsSkeletonRows columns={CONTACT_COLUMNS} />
      </ContactsTableFrame>
    </ContactsShell>
  );
};

export const ContactsPending = framePendingView(ContactsPendingView);
