import { MonthlyActivity } from "./monthly-activity";
import { ActivityShell } from "./monthly-activity.pending";

export const PersonalActivityPage = () => (
  <ActivityShell>
    <MonthlyActivity audience="self" />
  </ActivityShell>
);
export const FirmActivityPage = () => (
  <ActivityShell firm>
    <MonthlyActivity audience="organization" />
  </ActivityShell>
);
