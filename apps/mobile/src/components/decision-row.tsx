import { useRouter } from "expo-router";
import { useFormatter } from "use-intl";

import { ListItem, ListItemContent, ListSurface } from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";

import type { DecisionSummary } from "@/state/case-law";

/**
 * One decision, as the web's legal database lists it: its case number, and
 * under it the court, the date and the kind. The headnote is read in the
 * decision. The date is the day it was decided, never "2 days ago": Hermes
 * cannot format relative times. Tapping it opens the decision, or does what `onPress` says, as
 * search does to remember what found it.
 */
export const DecisionRow = ({
  decision,
  onPress,
  place,
}: {
  decision: DecisionSummary;
  onPress?: (() => void) | undefined;
  place: ListPlace;
}) => {
  const format = useFormatter();
  const router = useRouter();
  const decided =
    decision.decisionDate === null
      ? null
      : format.dateTime(new Date(decision.decisionDate), {
          day: "numeric",
          month: "short",
          timeZone: "UTC",
          year: "numeric",
        });

  return (
    <ListSurface place={place}>
      <ListItem
        onPress={
          onPress ??
          (() => {
            router.push({
              pathname: "/law/[decisionId]",
              params: {
                decisionId: decision.id,
                caseNumber: decision.caseNumber,
              },
            });
          })
        }
      >
        <ListItemContent
          description={decision.court}
          title={decision.caseNumber}
          trailing={[decided, decision.decisionType]
            .filter(Boolean)
            .join(" · ")}
        />
      </ListItem>
    </ListSurface>
  );
};
