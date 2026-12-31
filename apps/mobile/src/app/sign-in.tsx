import { useState, useTransition } from "react";
import type { ReactNode } from "react";

import { panic, Result } from "better-result";
import * as WebBrowser from "expo-web-browser";
import { useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocale, useTranslations } from "use-intl";

import { publicSiteUrl } from "@stll/api-contract/public-site";
import type { SignInOption } from "@stll/api-contract/sign-in-options";
import { AppleIcon, GoogleIcon, MicrosoftIcon } from "@stll/ui/brand-icons";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import { SetupArrival } from "@stll/ui/setup-arrival";
import { SetupCover } from "@stll/ui/setup-cover";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { StellaWordmark } from "@stll/ui/stella-wordmark";
import { Text } from "@stll/ui/text";

import { AuthBackdrop } from "@/components/auth-backdrop-view";
import {
  directProvidersFor,
  fetchServerAuthCapabilities,
  quietSignInRows,
  type ServerAuthCapabilities,
} from "@/connection/capabilities";
import { useSession } from "@/connection/session-provider";
import type { SignInError } from "@/connection/sign-in";
import { DEFAULT_SERVER_URL } from "@/env";
import {
  CircleAlertIcon,
  InfoIcon,
  MailIcon,
  MoreHorizontalIcon,
  SsoIcon,
} from "@/icons.gen";
import { useUiColors } from "@/theme";

/** Each way in: its mark, its full label, and the name that is enough beside
 *  other ways in. A string is a name nobody translates. */
const DIRECT_PROVIDERS = {
  apple: { Icon: AppleIcon, label: "continueWithApple", name: "Apple" },
  google: { Icon: GoogleIcon, label: "continueWithGoogle", name: "Google" },
  microsoft: {
    Icon: MicrosoftIcon,
    label: "continueWithMicrosoft",
    name: "Microsoft",
  },
  email: { Icon: MailIcon, label: "continueWithEmail", name: { key: "email" } },
  sso: { Icon: SsoIcon, label: "continueWithSso", name: "SSO" },
} as const satisfies Record<
  SignInOption,
  {
    Icon: React.ComponentType<{ color: string; size: number }>;
    label: string;
    name: string | { key: string };
  }
>;

/**
 * The first screen: a scan drops into its matter, and under it what the app
 * is for and the way in. Single sign-on is the main action and what else the
 * server offers sits quietly under it; without a readable capability list one
 * Sign in button leaves the choice to the browser. Another server hides
 * behind the options button.
 */
const SignInScreen = () => {
  const locale = useLocale();
  const t = useTranslations("signIn");
  const ui = useUiColors();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { signIn, state } = useSession();
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [failure, setFailure] = useState<SignInFailure | null>(null);
  const [capabilities, setCapabilities] = useState<{
    readonly serverUrl: string;
    readonly data: ServerAuthCapabilities;
  } | null>(null);
  const [activeProvider, setActiveProvider] = useState<SignInOption | null>(
    null,
  );
  const [pending, startTransition] = useTransition();

  useExternalSyncEffect(() => {
    let active = true;
    const requestedUrl = serverUrl;
    void fetchServerAuthCapabilities({
      fetch,
      serverUrlInput: requestedUrl,
      transport: { allowPlainHttp: __DEV__ },
    }).then((outcome) => {
      if (active) {
        setCapabilities(
          outcome.status === "loaded"
            ? { serverUrl: requestedUrl, data: outcome.capabilities }
            : null,
        );
      }
      return outcome;
    });
    return () => {
      active = false;
    };
  }, [serverUrl]);

  const submit = (provider?: SignInOption) => {
    if (pending) {
      return;
    }
    setOptionsOpen(false);
    setActiveProvider(provider ?? null);
    startTransition(async () => {
      const result = await signIn(serverUrl, provider);
      setFailure(Result.isError(result) ? failureOf(result.error) : null);
      setActiveProvider(null);
    });
  };

  const [leading, ...others] = directProvidersFor(
    capabilities?.serverUrl === serverUrl ? capabilities.data : null,
  );

  const sessionEnded = state.status === "signed-out" && state.ended;
  let notice: SignInNotice | null = null;
  if (failure !== null) {
    notice = { kind: "error", message: t(`errors.${failure}`) };
  } else if (sessionEnded) {
    notice = { kind: "info", message: t("sessionEnded") };
  }

  return (
    <>
      <SetupCover
        backdrop={<AuthBackdrop />}
        header={
          <View className="flex-row items-center justify-between">
            <StellaWordmark locale={locale} height={24} />
            <Button
              accessibilityLabel={t("options")}
              hitSlop={8}
              onPress={() => {
                setOptionsOpen(true);
              }}
              size="icon-xl"
              variant="ghost"
            >
              <MoreHorizontalIcon color={ui.mutedForeground} size={20} />
            </Button>
          </View>
        }
        insets={insets}
        notice={notice === null ? null : <SignInNoticeBanner notice={notice} />}
        picture={
          <SetupArrival
            done={t("scene.saved")}
            item={{
              detail: t("scene.scanDetail"),
              kind: "scan",
              title: t("scene.scan"),
            }}
            matter={t("scene.matter")}
          />
        }
        primary={
          leading === undefined
            ? {
                busy: pending,
                label: t("submit"),
                onAct: () => {
                  submit();
                },
              }
            : {
                busy: pending && activeProvider === leading,
                icon: (
                  <ProviderIcon
                    color={ui.primaryForeground}
                    provider={leading}
                  />
                ),
                label: t(DIRECT_PROVIDERS[leading].label),
                onAct: () => {
                  submit(leading);
                },
              }
        }
        reason={t("reason")}
        title={t("title")}
      >
        {others.length === 0 ? null : (
          <View className="gap-2">
            {quietSignInRows(others, width).map((row) => (
              <View className="flex-row gap-2" key={row.join(" ")}>
                {row.map((provider) => {
                  const { label, name } = DIRECT_PROVIDERS[provider];
                  return (
                    <Button
                      accessibilityLabel={t(label)}
                      // Equal shares of the row, whatever the names say.
                      className="min-w-0 flex-1 basis-0"
                      disabled={pending}
                      icon={
                        <ProviderIcon
                          color={ui.foreground}
                          provider={provider}
                        />
                      }
                      key={provider}
                      loading={pending && activeProvider === provider}
                      onPress={() => {
                        submit(provider);
                      }}
                      size="lg"
                      variant="outline"
                    >
                      {typeof name === "string" ? name : t(name.key)}
                    </Button>
                  );
                })}
              </View>
            ))}
          </View>
        )}
        <Text variant="meta">
          {t.rich("terms", {
            terms: (chunks: ReactNode) => (
              <Text
                accessibilityRole="link"
                className="underline"
                onPress={() => {
                  void WebBrowser.openBrowserAsync(publicSiteUrl("terms"));
                }}
                variant="meta"
              >
                {chunks}
              </Text>
            ),
          })}
        </Text>
      </SetupCover>
      <Sheet onOpenChange={setOptionsOpen} open={optionsOpen}>
        <SheetPopup>
          <SheetHeader>
            <SheetTitle>{t("options")}</SheetTitle>
            <SheetClose>{t("done")}</SheetClose>
          </SheetHeader>
          <View className="gap-2">
            <Text variant="label">{t("serverTitle")}</Text>
            <Text variant="caption">{t("serverDescription")}</Text>
          </View>
          <Input
            accessibilityLabel={t("serverLabel")}
            autoCapitalize="none"
            autoComplete="url"
            autoCorrect={false}
            disabled={pending}
            inputMode="url"
            onChangeText={setServerUrl}
            onSubmitEditing={() => {
              submit();
            }}
            placeholder={t("serverPlaceholder")}
            returnKeyType="go"
            textContentType="URL"
            value={serverUrl}
          />
          {serverUrl === DEFAULT_SERVER_URL ? null : (
            <Button
              onPress={() => {
                setServerUrl(DEFAULT_SERVER_URL);
              }}
              variant="outline"
            >
              {t("useStella")}
            </Button>
          )}
        </SheetPopup>
      </Sheet>
    </>
  );
};

export default SignInScreen;

const ProviderIcon = ({
  color,
  provider,
}: {
  color: string;
  provider: SignInOption;
}) => {
  const { Icon } = DIRECT_PROVIDERS[provider];
  return <Icon color={color} size={20} />;
};

type SignInNotice =
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "info"; readonly message: string };

const SignInNoticeBanner = ({ notice }: { readonly notice: SignInNotice }) => {
  const ui = useUiColors();
  switch (notice.kind) {
    case "info":
      return (
        <View className="border-border-subtle bg-background/75 flex-row items-center gap-2.5 rounded-xl border px-3.5 py-2.5">
          <InfoIcon color={ui.mutedForeground} size={16} />
          <Text
            accessibilityLiveRegion="polite"
            className="text-foreground flex-1"
            variant="caption"
          >
            {notice.message}
          </Text>
        </View>
      );
    case "error":
      return (
        <View className="border-destructive/20 bg-destructive/10 flex-row items-center gap-2.5 rounded-xl border px-3.5 py-2.5">
          <CircleAlertIcon color={ui.destructiveForeground} size={16} />
          <Text
            accessibilityLiveRegion="polite"
            className="flex-1"
            variant="error"
          >
            {notice.message}
          </Text>
        </View>
      );
    default:
      notice satisfies never;
      return panic("Unhandled sign-in notice kind");
  }
};

type SignInFailure = "address" | "unreachable" | "denied" | "failed";

/**
 * What the person is told, by failure kind. Closing the browser is their own
 * choice and says nothing; an attempt the server cannot vouch for is a plain
 * failure, never a hint about why.
 */
function failureOf(error: SignInError): SignInFailure | null {
  switch (error._tag) {
    case "ServerUrlError":
      return "address";
    case "DiscoveryError":
    case "ClientRegistrationError":
      return "unreachable";
    case "AuthorizationError":
      switch (error.failure) {
        case "cancelled":
          return null;
        case "denied":
          return "denied";
        case "mismatched":
        case "malformed":
          return "failed";
        default:
          error.failure satisfies never;
          return panic("Unhandled authorization failure");
      }
    case "TokenError":
      return "failed";
    default:
      error satisfies never;
      return panic("Unhandled sign-in error");
  }
}
