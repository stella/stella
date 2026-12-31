import { Stack, useLocalSearchParams } from "expo-router";

import { MatterEntities } from "@/components/matter-entities";
import { MatterName } from "@/components/matter-name";
import { useSession } from "@/connection/session-provider";
import { MATTER_FILTERS } from "@/state/matter-entities";

/** Everything in one matter: its folders, documents and tasks. */
const MatterFilesScreen = () => {
  const { filter, workspaceId } = useLocalSearchParams<{
    /** One of `MATTER_FILTERS`; everything without it. */
    filter?: string;
    workspaceId: string;
  }>();
  const opensWith = MATTER_FILTERS.find((known) => known === filter) ?? "all";
  const { state } = useSession();

  return (
    <>
      <MatterName fallback="" matterId={workspaceId}>
        {(title) => <Stack.Screen options={{ title }} />}
      </MatterName>
      {state.status === "signed-in" ? (
        <MatterEntities
          opensWith={opensWith}
          source={state.source}
          workspaceId={workspaceId}
        />
      ) : null}
    </>
  );
};

export default MatterFilesScreen;
