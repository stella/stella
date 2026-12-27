import { Stack, useLocalSearchParams } from "expo-router";

import { MatterEntities } from "@/components/matter-entities";
import { MatterName } from "@/components/matter-name";
import { useSession } from "@/connection/session-provider";

/** Everything in one matter: its folders, documents and tasks. */
const MatterFilesScreen = () => {
  const { workspaceId } = useLocalSearchParams<{ workspaceId: string }>();
  const { state } = useSession();

  return (
    <>
      <MatterName fallback="" matterId={workspaceId}>
        {(title) => <Stack.Screen options={{ title }} />}
      </MatterName>
      {state.status === "signed-in" ? (
        <MatterEntities source={state.source} workspaceId={workspaceId} />
      ) : null}
    </>
  );
};

export default MatterFilesScreen;
