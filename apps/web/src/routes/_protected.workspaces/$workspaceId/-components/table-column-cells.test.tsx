import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { plugin } from "bun";
import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import { resolveActionCapabilities } from "@/lib/organization/feature-access/action-capabilities.logic";
import { ActionCapabilitiesProvider } from "@/lib/organization/feature-access/capability-actions";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceEntity, WorkspaceProperty } from "@/lib/types";
import { TableCellOpen } from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-cell-engagement";

// Match Vite's asset URL transform; no worker or PDF is executed by a cell.
plugin({
  name: "table-column-cells-worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
const { PropertyCell } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/table-column-cells");

const entityId = toSafeId<"entity">("synthetic-document");
const fileProperty = toSafeId<"property">("synthetic-file");
const property = {
  id: toSafeId<"property">("synthetic-answer"),
  name: "Counterparty",
  createdAt: "2026-01-01T00:00:00Z",
  workspaceId: toSafeId<"workspace">("synthetic-matter"),
  status: "fresh",
  kinds: null,
  content: { version: 1, type: "text" },
  tool: {
    version: 1,
    type: "ai-model",
    prompt: "Synthetic prompt",
    dependencies: [],
  },
} as const satisfies WorkspaceProperty;
const file = {
  entityId,
  id: toSafeId<"field">("synthetic-file-field"),
  propertyId: fileProperty,
  content: {
    type: "file",
    version: 1,
    id: "synthetic-file-id",
    fileName: "supplier-agreement.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1,
    sha256Hex: "",
    encrypted: false,
    pdfFileId: null,
  },
} as const;
const entity = {
  entityId,
  kind: "document",
  name: "Synthetic document",
  parentId: null,
  createdAt: "2026-01-01T00:00:00Z",
  createdBy: null,
  createdByUserId: null,
  createdByImage: null,
  createdByDeletedAt: null,
  updatedAt: null,
  version: 1,
  currentVersionReference: null,
  status: null,
  priority: null,
  listItemType: "task",
  dueDate: null,
  agendaKind: "task",
  startAt: null,
  endAt: null,
  occurredAt: null,
  remindAt: null,
  allDay: false,
  timeZone: null,
  location: null,
  onlineMeetingUrl: null,
  availability: null,
  sensitivity: null,
  organizer: null,
  attendees: null,
  recurrence: null,
  agendaSource: "manual",
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  externalICalUid: null,
  readOnly: false,
  sortOrder: null,
  activeEditBy: null,
  fields: {
    [fileProperty]: file,
    [property.id]: {
      entityId,
      id: toSafeId<"field">("synthetic-answer-field"),
      propertyId: property.id,
      content: { type: "text", value: "Granite Properties", version: 1 },
    },
  },
  cellMetadata: {},
  assignees: [],
} satisfies WorkspaceEntity;

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "member@example.test",
  image: null,
  name: "Fixture member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const capabilities = resolveActionCapabilities({
  role: "member",
  ai: true,
  deepl: false,
  ocr: undefined,
  desktop: "none",
  settings: undefined,
});

const { PhoneRow } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/table/table-phone-list");

const renderCell = (child: ReactNode, open = false) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={new QueryClient()}>
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <ActionCapabilitiesProvider value={capabilities}>
              <TableCellOpen value={open}>{child}</TableCellOpen>
            </ActionCapabilitiesProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );

const buttonNames = (open: boolean) =>
  [
    ...renderCell(
      <PropertyCell entity={entity} property={property} />,
      open,
    ).matchAll(/<button[^>]*aria-label="([^"]*)"/gu),
  ].map((match) => match[1]);

test("an answer carries its own actions only while its cell is open", () => {
  const actions = [messages.common.preview, messages.common.regenerate];
  expect(buttonNames(true)).toEqual(expect.arrayContaining(actions));
  for (const action of actions) {
    expect(buttonNames(false)).not.toContain(action);
  }
});

const phoneRow = (row: WorkspaceEntity, column: WorkspaceProperty) =>
  renderCell(
    <PhoneRow
      entity={{ ...row, children: [] }}
      properties={[column]}
      taskDetails={() => null}
      workspaceId={property.workspaceId}
    />,
  );

test("a filename consisting only of an extension stays visible in the table and list", () => {
  const column = {
    ...property,
    id: fileProperty,
    content: { version: 1, type: "file" },
  } as const;
  const row = {
    ...entity,
    name: null,
    fields: {
      [fileProperty]: {
        ...file,
        content: { ...file.content, fileName: ".pdf" },
      },
    },
  };
  const table = renderCell(<PropertyCell entity={row} property={column} />);
  expect(table).toContain("data-file-name");
  expect(table).not.toContain('class="sr-only">.pdf');
  expect(phoneRow(row, column)).toContain(">.pdf<wbr");
});

test("a resolved record shows its summary in the phone list", () => {
  const column = {
    ...property,
    content: { version: 1, type: "record", shape: { type: "tool-output" } },
  } as const;
  const row: WorkspaceEntity = {
    ...entity,
    fields: {
      [property.id]: {
        entityId,
        id: toSafeId<"field">("synthetic-record"),
        propertyId: property.id,
        content: {
          version: 1,
          type: "record",
          schemaVersion: 1,
          state: {
            status: "resolved",
            input: { name: "Granite" },
            provenance: {
              url: "https://example.test/entry",
              retrievedAt: property.createdAt,
              sha256: "0".repeat(64),
            },
            result: { kind: "one", record: { name: "Granite Properties" } },
          },
        },
      },
    },
  };
  expect(phoneRow(row, column)).toContain("Granite Properties");
});
