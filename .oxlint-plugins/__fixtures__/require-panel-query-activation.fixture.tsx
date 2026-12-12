// Passive regression fixture for `require-panel-query-activation`.

import { useQuery } from "@tanstack/react-query";

const options = {
  queryKey: ["panel"],
  queryFn: async () => await Promise.resolve("ready"),
};

export const Flagged = ({ active }: { active: boolean }) => {
  // oxlint-disable-next-line require-panel-query-activation/require-panel-query-activation
  const query = useQuery(options);
  return <section hidden={!active}>{query.data}</section>;
};

export const Allowed = ({ active }: { active: boolean }) => {
  // expect-clean: require-panel-query-activation/require-panel-query-activation
  const query = useQuery({ ...options, enabled: active });
  return <section hidden={!active}>{query.data}</section>;
};
