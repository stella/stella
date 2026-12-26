import { useRef } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import {
  captureSessionQueryOwner,
  isCurrentSessionQueryOwner,
} from "@/lib/account/auth-query-owner";

/**
 * Starts a wait that ends when the component goes away or the member signs
 * out or switches organization; the write itself goes on.
 */
export const useSharepointWriteWait = () => {
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  useMountEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  });
  return () => {
    const owner = captureSessionQueryOwner(queryClient);
    return () =>
      mounted.current &&
      (owner === undefined || isCurrentSessionQueryOwner(queryClient, owner));
  };
};

/** Says that a write has no confirmed outcome, without calling it failed. */
export const useUnconfirmedWriteNotice = () => {
  const t = useTranslations();
  return () => {
    stellaToast.add({
      type: "warning",
      title: t("sharepoint.save.title"),
      description: t("sharepoint.import.unconfirmed"),
    });
  };
};
