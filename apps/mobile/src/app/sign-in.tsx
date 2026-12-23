import { useState, useTransition } from "react";
import type { ReactNode } from "react";

import { panic, Result } from "better-result";
import * as WebBrowser from "expo-web-browser";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocale, useTranslations } from "use-intl";

import { publicSiteUrl } from "@stll/api-contract/public-site";
import { BRAND_CLAIM } from "@stll/brand/claim";
import { AppleIcon, GoogleIcon, MicrosoftIcon } from "@stll/ui/brand-icons";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { StellaWordmarkLatin } from "@stll/ui/stella-wordmark";
import { Text } from "@stll/ui/text";

import { AuthBackdrop } from "@/components/auth-backdrop-view";
import {
  directProvidersFor,
  fetchServerAuthCapabilities,
  type MobileSignInProvider,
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

/** The widest the sign-in panel grows. */
const SIGN_IN_MAX_WIDTH = 520;

const DIRECT_PROVIDERS = {
  apple: { Icon: AppleIcon, label: "continueWithApple" },
  google: { Icon: GoogleIcon, label: "continueWithGoogle" },
  microsoft: { Icon: MicrosoftIcon, label: "continueWithMicrosoft" },
  email: { Icon: MailIcon, label: "continueWithEmail" },
  sso: { Icon: SsoIcon, label: "continueWithSso" },
} as const satisfies Record<
  MobileSignInProvider,
  { Icon: React.ComponentType<{ color: string; size: number }>; label: string }
>;

/**
 * The web sign-in, on the phone: its backdrop, wordmark and beta mark, its
 * headline, and direct sign-in options matching the server's capabilities
 * (falling back to a single Sign in button when capabilities are unavailable).
 * Another server hides behind the options button.
 */
const SignInScreen = () => {
  const t = useTranslations("signIn");
  const locale = useLocale();
  const ui = useUiColors();
  const insets = useSafeAreaInsets();
  const { signIn, state } = useSession();
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [failure, setFailure] = useState<SignInFailure | null>(null);
  const [capabilities, setCapabilities] = useState<{
    readonly serverUrl: string;
    readonly data: ServerAuthCapabilities;
  } | null>(null);
  const [activeProvider, setActiveProvider] =
    useState<MobileSignInProvider | null>(null);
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

  const submit = (provider?: MobileSignInProvider) => {
    setOptionsOpen(false);
    setActiveProvider(provider ?? null);
    startTransition(async () => {
      const result = await signIn(serverUrl, provider);
      setFailure(Result.isError(result) ? failureOf(result.error) : null);
      setActiveProvider(null);
    });
  };

  const directProviders = directProvidersFor(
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
    <View className="flex-1">
      <AuthBackdrop />
      {/* On an iPad the panel keeps a phone's measure, centred, as the web's
          auth panel does on a wide screen. */}
      <View
        className="w-full flex-1 self-center px-8"
        style={{
          maxWidth: SIGN_IN_MAX_WIDTH,
          paddingBottom: insets.bottom + 24,
          paddingTop: insets.top + 24,
        }}
      >
        <View className="flex-row items-center justify-between">
          <StellaWordmarkLatin height={24} />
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
        <View className="flex-1 justify-center gap-5">
          <Text accessibilityRole="header" variant="display">
            {BRAND_CLAIM[locale]}
          </Text>
          <Text variant="caption">{t("subtitle")}</Text>
        </View>
        <View className="gap-4">
          {notice === null ? null : <SignInNoticeBanner notice={notice} />}
          {directProviders.length === 0 ? (
            <Button
              disabled={pending || serverUrl.trim() === ""}
              loading={pending}
              onPress={() => {
                submit();
              }}
              size="lg"
            >
              {t("submit")}
            </Button>
          ) : (
            <View className="gap-2.5">
              {directProviders.map((provider, index) => {
                const { Icon, label } = DIRECT_PROVIDERS[provider];
                return (
                  <Button
                    icon={
                      <Icon
                        color={
                          index === 0 ? ui.primaryForeground : ui.foreground
                        }
                        size={20}
                      />
                    }
                    disabled={pending || serverUrl.trim() === ""}
                    key={provider}
                    loading={pending && activeProvider === provider}
                    onPress={() => {
                      submit(provider);
                    }}
                    size="lg"
                    variant={index === 0 ? "default" : "outline"}
                  >
                    {t(label)}
                  </Button>
                );
              })}
            </View>
          )}
          <Text variant="caption">
            {t.rich("terms", {
              terms: (chunks: ReactNode) => (
                <Text
                  accessibilityRole="link"
                  onPress={() => {
                    void WebBrowser.openBrowserAsync(publicSiteUrl("terms"));
                  }}
                  variant="link"
                >
                  {chunks}
                </Text>
              ),
            })}
          </Text>
        </View>
      </View>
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
    </View>
  );
};

export default SignInScreen;

type SignInNotice =
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "info"; readonly message: string };

const SignInNoticeBanner = ({ notice }: { readonly notice: SignInNotice }) => {
  const ui = useUiColors();
  switch (notice.kind) {
    case "info":
      return (
        <View className="border-border/60 bg-background/75 flex-row items-center gap-2.5 rounded-xl border px-3.5 py-2.5">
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
