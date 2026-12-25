import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { StatCard } from "@/components/overview-stat-card";
import type { StatCardLabel } from "@/components/overview-stat-card.pending";
import messages from "@/i18n/langs/en.json";

const CARDS = {
  "common.workflows": { label: "common.workflows", name: "Workflows" },
  "workspaces.overview.nextDeadline": {
    label: "workspaces.overview.nextDeadline",
    name: "Next deadline",
  },
  "workspaces.overview.openTasks": {
    label: "workspaces.overview.openTasks",
    name: "Open agenda",
  },
  "workspaces.overview.timeThisWeek": {
    label: "workspaces.overview.timeThisWeek",
    name: "Time this week",
  },
  "workspaces.overview.totalDocuments": {
    label: "workspaces.overview.totalDocuments",
    name: "Total documents",
  },
} as const satisfies {
  [Label in StatCardLabel]: { label: Label; name: string };
};

test.each(Object.values(CARDS))(
  "the $name card names its number and shows it once",
  ({ label, name }) => {
    const markup = renderToStaticMarkup(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <StatCard icon={null} label={label} value={42} />
      </IntlProvider>,
    );

    expect(markup.split(/<[^>]+>/u).filter(Boolean)).toEqual([name, "42"]);
  },
);
