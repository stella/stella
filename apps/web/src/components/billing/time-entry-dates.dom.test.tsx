import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const {
  serveTimeEntries,
  TIME_ENTRY_MATTER,
  timeEntryFormsClient,
  TimeEntryFormsHost,
} = await import("@/__fixtures__/time-entry-forms");
const { citationCheckSettings } =
  await import("@/__fixtures__/citation-check-settings");
const { localISODate } = await import("@/lib/local-iso-date");
const { roleOptions } = await import("@/lib/auth-queries");
const { createFormatter } = await import("use-intl");
const { MEDIUM_DATE, plainDateEpoch } = await import("./format-plain-date");
const { ManualTimeEntryForm } = await import("./manual-time-entry-form");

const originalFetch = globalThis.fetch;

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const daysAgo = (days: number) =>
  Temporal.PlainDate.from(localISODate()).subtract({ days }).toString();

const readableDate = (date: string) =>
  createFormatter({ locale: "en-GB", timeZone: "UTC" }).dateTime(
    plainDateEpoch(date),
    MEDIUM_DATE,
  );

const windowLimit = (days: number) =>
  `Time can be recorded up to ${days} days back, from ${readableDate(daysAgo(days))}. For older dates, ask an administrator.`;

type TimePolicy = {
  timeEditWindowDays: number;
  timeLockedThroughMonth?: string;
};

const policySettings = (policy: TimePolicy) => () =>
  Response.json({ ...citationCheckSettings("hidden"), ...policy });

type MountFormOptions = {
  dateWorked: string;
  role: "owner" | "member" | "loading";
  settings: () => Response | Promise<Response>;
};

const mountForm = async ({ dateWorked, role, settings }: MountFormOptions) => {
  serveTimeEntries({ entries: [], settings });
  const client = timeEntryFormsClient(role === "loading" ? {} : { role });
  if (role === "loading") {
    client.removeQueries({ queryKey: roleOptions.queryKey });
  }
  const submitted: string[] = [];
  render(
    <TimeEntryFormsHost client={client} messages={messages}>
      <ManualTimeEntryForm
        defaultValues={{
          dateWorked,
          durationMinutes: 30,
          narrative: "Review lease schedule",
          narrativeLanguage: null,
          billable: false,
        }}
        onCancel={() => undefined}
        onSubmit={async (values) => {
          submitted.push(values.dateWorked);
          await Promise.resolve();
        }}
        pending={false}
        userId="user-1"
        workspaceId={TIME_ENTRY_MATTER.id}
      />
    </TimeEntryFormsHost>,
  );
  const save = await screen.findByRole("button", {
    name: messages.common.save,
  });
  return { save, submitted };
};

const saveIt = async (save: HTMLElement) => {
  await act(async () => {
    fireEvent.click(save);
  });
};

describe("the days a time entry form allows", () => {
  test("an approver saves a day outside the window and sees no limit", async () => {
    const dateWorked = daysAgo(120);
    const { save, submitted } = await mountForm({
      dateWorked,
      role: "owner",
      settings: policySettings({ timeEditWindowDays: 90 }),
    });
    await saveIt(save);
    await waitFor(() => expect(submitted).toEqual([dateWorked]));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(windowLimit(90))).toBeNull();
  });

  test("a 30-day organization refuses the 31st day and says the limit", async () => {
    const { save, submitted } = await mountForm({
      dateWorked: daysAgo(31),
      role: "member",
      settings: policySettings({ timeEditWindowDays: 30 }),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      windowLimit(30),
    );
    expect(save.getAttribute("aria-disabled")).toBe("true");
    await saveIt(save);
    expect(submitted).toEqual([]);
  });

  test("a 30-day organization accepts the 30th day and still names the limit", async () => {
    const dateWorked = daysAgo(30);
    const { save, submitted } = await mountForm({
      dateWorked,
      role: "member",
      settings: policySettings({ timeEditWindowDays: 30 }),
    });
    expect(await screen.findByText(windowLimit(30))).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await saveIt(save);
    await waitFor(() => expect(submitted).toEqual([dateWorked]));
  });

  test("a closed month is refused for an approver too, with its last day", async () => {
    const lockedThrough = daysAgo(40);
    const { save } = await mountForm({
      dateWorked: lockedThrough,
      role: "owner",
      settings: policySettings({
        timeEditWindowDays: 90,
        timeLockedThroughMonth: lockedThrough,
      }),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      `Time is locked through ${readableDate(lockedThrough)}. Choose a later date.`,
    );
    expect(save.getAttribute("aria-disabled")).toBe("true");
  });

  const unread = [
    {
      reads: "the policy is loading",
      role: "member",
      settings: async () => await Promise.withResolvers<Response>().promise,
    },
    {
      reads: "the policy failed to load",
      role: "member",
      settings: () => new Response(null, { status: 503 }),
    },
    {
      reads: "the role is unknown",
      role: "loading",
      settings: policySettings({ timeEditWindowDays: 30 }),
    },
  ] as const;
  for (const { reads, role, settings } of unread) {
    test(`claims no limit while ${reads}`, async () => {
      const dateWorked = daysAgo(400);
      const { save, submitted } = await mountForm({
        dateWorked,
        role,
        settings,
      });
      await saveIt(save);
      await waitFor(() => expect(submitted).toEqual([dateWorked]));
      expect(screen.queryByRole("alert")).toBeNull();
    });
  }
});
