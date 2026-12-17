import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { DefaultError, UseMutationResult } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { SESSION_SIGN_IN_REVIEW } from "@stll/api-contract/session-sign-ins";
import type {
  SESSION_SIGN_IN_REVIEW_DECISIONS,
  SessionSignInReview,
} from "@stll/api-contract/session-sign-ins";
import { ItemRow, RowsEmpty, RowsPanel, RowsSection } from "@stll/ui/rows";
import { stellaToast } from "@stll/ui/toast";

import { useFormatter, useRelativeTime } from "@/i18n/formatting-context";
import { reviewSessionSignIn } from "@/lib/account/session-sign-ins";
import { useAnalytics } from "@/lib/analytics/provider";
import { notifyUserError } from "@/lib/errors/user-toast";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { resourceMutation } from "@/lib/workspace-realtime";
import type {
  ReviewCardState,
  SignedInDevice,
} from "@/routes/_protected.settings/-account.security.logic";
import { useDeviceWording } from "@/routes/_protected.settings/-components/account/security/device-wording";
import { SignInMap } from "@/routes/_protected.settings/-components/account/security/sign-in-map";
import { SIGN_IN_METHODS_SECTION_ID } from "@/routes/_protected.settings/-components/account/sign-in-methods.pending";

type SignInReviewCardProps = {
  state: ReviewCardState;
  /** Signs the reviewed device out; the page remembers the outcome. */
  onSignOut: (device: SignedInDevice) => void;
  signOutPending: boolean;
  /** Leaves the review, back to the page without a target. */
  onDismiss: () => void;
};

/**
 * "Was this you?" for the sign-in the new-device email linked to: confirm
 * it (the toaster offers the undo), or sign the device out and see what to
 * check next.
 */
export const SignInReviewCard = ({
  state,
  onSignOut,
  signOutPending,
  onDismiss,
}: SignInReviewCardProps) => {
  const t = useTranslations();
  const { deviceLabel } = useDeviceWording();
  const decide = useReviewDecision();

  switch (state.type) {
    case "none":
      return null;
    case "ask":
      return (
        <AskCard
          decisionPending={decide.isPending}
          device={state.device}
          onConfirm={() =>
            decide.mutate({
              device: state.device,
              review: SESSION_SIGN_IN_REVIEW.confirmed,
            })
          }
          onSignOut={() => onSignOut(state.device)}
          signOutPending={signOutPending}
        />
      );
    case "signedOut":
      return (
        <div role="status">
          <RowsSection>
            <ItemRow
              title={t("settings.account.security.reviewSignedOutTitle", {
                device: deviceLabel(state.deviceName),
              })}
              description={t("settings.account.security.reviewSignedOutBody")}
              actions={[
                {
                  kind: "link",
                  label: t("settings.account.security.reviewCheckMethods"),
                  href: `#${SIGN_IN_METHODS_SECTION_ID}`,
                },
                { kind: "button", label: t("common.back"), onPress: onDismiss },
              ]}
            />
          </RowsSection>
        </div>
      );
    case "gone":
      return (
        <div role="status">
          <RowsSection>
            <RowsEmpty
              message={t("settings.account.security.reviewGone")}
              action={{
                kind: "button",
                label: t("common.close"),
                onPress: onDismiss,
              }}
            />
          </RowsSection>
        </div>
      );
    default:
      state satisfies never;
      return panic("Unknown review card state");
  }
};

type AskCardProps = {
  device: SignedInDevice;
  decisionPending: boolean;
  signOutPending: boolean;
  onConfirm: () => void;
  onSignOut: () => void;
};

const AskCard = ({
  device,
  decisionPending,
  signOutPending,
  onConfirm,
  onSignOut,
}: AskCardProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const { deviceLabel, placeLabel } = useDeviceWording();
  const place =
    device.location.type === "known" ? placeLabel(device.location) : null;
  const busy = decisionPending || signOutPending;
  const details = [
    place === null
      ? t("settings.account.security.unknownLocation")
      : t("settings.account.security.placeApproximate", { place }),
    ...(device.ipAddress === null ? [] : [`\u2066${device.ipAddress}\u2069`]),
    format.dateTime(device.signedInAt, MEDIUM_DATE_SHORT_TIME_FORMAT),
  ];
  return (
    <RowsSection title={t("settings.account.security.reviewTitle")}>
      <ItemRow
        title={deviceLabel(device.name)}
        description={details.join(" · ")}
        badge={t("settings.account.security.reviewBadge", {
          time: relativeTime(device.signedInAt),
        })}
        state={busy ? { type: "pending" } : undefined}
        actions={[
          {
            kind: "button",
            label: t("settings.account.security.reviewConfirm"),
            onPress: onConfirm,
            pending: decisionPending,
          },
          {
            kind: "button",
            label: t("settings.account.security.reviewReject"),
            onPress: onSignOut,
            pending: signOutPending,
          },
        ]}
      />
      {device.location.type === "known" &&
        device.location.coordinates !== null && (
          <RowsPanel>
            <SignInMap
              alt={t("settings.account.security.mapLabel", {
                place: place ?? "",
              })}
              className="aspect-2/1 w-full rounded-lg object-cover"
              sessionId={device.id}
            />
          </RowsPanel>
        )}
    </RowsSection>
  );
};

type ReviewDecision = {
  device: SignedInDevice;
  review: (typeof SESSION_SIGN_IN_REVIEW_DECISIONS)[number];
};

/**
 * Moves the reviewed sign-in; its resource contract refreshes the list. A
 * confirmation is reported with an undo that puts the review back.
 */
const useReviewDecision = () => {
  const t = useTranslations();
  const { deviceLabel } = useDeviceWording();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  // Declared, not inferred: the toast's Undo calls this mutation from inside
  // its own options, a cycle inference cannot resolve.
  const decision: UseMutationResult<
    SessionSignInReview,
    DefaultError,
    ReviewDecision
  > = useMutation({
    mutationFn: resourceMutation({
      mutation: "reviewSessionSignIn",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async ({ device, review }: ReviewDecision) =>
        await reviewSessionSignIn({ sessionId: device.id, review }),
    }),
    onSuccess: (_review, { device, review }) => {
      if (review !== SESSION_SIGN_IN_REVIEW.confirmed) {
        return;
      }
      stellaToast.add({
        title: t("settings.account.security.reviewConfirmed", {
          device: deviceLabel(device.name),
        }),
        type: "success",
        action: {
          label: t("common.undo"),
          onClick: () => {
            decision.mutate({ device, review: SESSION_SIGN_IN_REVIEW.pending });
          },
        },
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "SignInReviewCard:decide",
        scope: { type: "handler", handlerId: "SignInReviewCard:decide" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
  return decision;
};
