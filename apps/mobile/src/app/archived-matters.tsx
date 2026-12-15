import { Suspense, use, useTransition } from "react";

import { Result } from "better-result";
import { Stack, useRouter } from "expo-router";
import { FlatList, RefreshControl, View } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Loader } from "@stll/ui/loader";
import { MatterIcon } from "@stll/ui/matter-icon";
import { Separator } from "@stll/ui/separator";
import { Text } from "@stll/ui/text";

import { useRevisedLoad } from "@/components/changes";
import { EmptyCard } from "@/components/empty-state-screen";
import { LoadFailedCard } from "@/components/load-failure";
import { listContentStyle } from "@/components/screen-content";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import type { ApiError } from "@/state/api-request";
import { listMatters } from "@/state/matters";
import type { MatterSummary } from "@/state/matters";
import { useAppColors } from "@/theme";

type ArchivedLoad = Promise<Result<MatterSummary[], ApiError>>;

/**
 * The person's archived matters, as the web's matters list shows them under
 * its archived filter. One opens as any matter does, where its details can
 * restore it.
 */
const ArchivedMattersScreen = () => {
  const t = useTranslations("matters");
  const { state } = useSession();
  return (
    <>
      <Stack.Screen options={{ title: t("archivedMatters") }} />
      {state.status === "signed-in" ? (
        <ArchivedMatters source={state.source} />
      ) : null}
    </>
  );
};

const ArchivedMatters = ({ source }: { source: AccessTokenSource }) => {
  const { end } = useSession();
  const load = async () => {
    const result = await listMatters({ fetch, source, status: "archived" });
    if (Result.isError(result) && result.error._tag === "SignedOutError") {
      end(source);
    }
    return result;
  };
  const [archived, setArchived] = useRevisedLoad(load, ["matters"]);
  const [refreshing, startRefresh] = useTransition();
  return (
    <Suspense fallback={<Loader className="flex-1" />}>
      <LoadedArchived
        load={archived}
        onReload={() => {
          startRefresh(() => {
            setArchived(load());
          });
        }}
        refreshing={refreshing}
      />
    </Suspense>
  );
};

const LoadedArchived = ({
  load,
  onReload,
  refreshing,
}: {
  load: ArchivedLoad;
  onReload: () => void;
  refreshing: boolean;
}) => {
  const t = useTranslations("matters");
  const locale = useLocale();
  const colors = useAppColors();
  const router = useRouter();
  const result = use(load);
  const matters = Result.isOk(result) ? result.value : [];

  return (
    <FlatList
      contentContainerStyle={listContentStyle(matters.length === 0)}
      ListEmptyComponent={
        Result.isOk(result) ? (
          <EmptyCard
            description={t("archivedEmpty")}
            title={t("archivedMatters")}
          />
        ) : (
          <LoadFailedCard
            error={result.error}
            onRetry={onReload}
            retryLabel={t("retry")}
            title={t("loadFailed")}
          />
        )
      }
      contentInsetAdjustmentBehavior="automatic"
      data={matters}
      keyExtractor={(matter) => matter.id}
      refreshControl={
        <RefreshControl
          onRefresh={onReload}
          refreshing={refreshing}
          tintColor={colors.muted}
        />
      }
      renderItem={({ item: matter }) => (
        <Button
          onPress={() => {
            router.push({
              pathname: "/matter/[workspaceId]",
              params: { name: matter.name, workspaceId: matter.id },
            });
          }}
          size="row"
          variant="ghost"
        >
          <Separator className="absolute inset-x-0 bottom-0" />
          <View className="flex-1 flex-row items-center gap-3 px-4">
            <MatterIcon
              locale={locale}
              matter={{
                id: matter.id,
                color: matter.color ?? null,
                name: matter.name,
              }}
              size={18}
            />
            <View className="flex-1 gap-0.5">
              <Text numberOfLines={1} variant="rowTitle">
                {matter.name}
              </Text>
              {matter.client?.displayName !== undefined ? (
                <Text numberOfLines={1} variant="caption">
                  {matter.client.displayName}
                </Text>
              ) : null}
            </View>
          </View>
        </Button>
      )}
    />
  );
};

export default ArchivedMattersScreen;
