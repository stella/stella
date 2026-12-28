import { useState } from "react";

import { MailIcon } from "lucide-react-native";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  useWindowDimensions,
  View,
} from "react-native";
import { useCSSVariable } from "uniwind";

import { useExternalSyncEffect } from "../effects/effects";
import { DocumentMark } from "./document-mark.native";
import { MatterIcon } from "./matter-icon.native";
import {
  SETUP_ARRIVAL_EDGE_CLASS_NAME,
  SETUP_ARRIVAL_FILM,
  SETUP_ARRIVAL_NOTICE_PX,
  SETUP_ARRIVAL_ROW_PX,
  SETUP_ARRIVAL_WAIT_PX,
  type SetupArrivalContract,
} from "./setup-arrival.shared";
import { SetupDone, SetupSurface } from "./setup-stage.native";
import { Text } from "./text.native";

/** The film's clock runs from its start to the end of its last moment. */
const FILM_MS =
  SETUP_ARRIVAL_FILM.notice.delay + SETUP_ARRIVAL_FILM.notice.duration;

/** The screen width up to which the picture keeps its drawn size; past it, on
 *  a tablet, the picture grows with the screen so it still fills its stage. */
const DRAWN_FOR_WIDTH = 560;

/**
 * The web's arrival (./setup-arrival.tsx) on a phone: an email or a scan
 * drops into its matter and the matter says so. With reduced motion it is
 * the last moment.
 */
export const SetupArrival = ({ done, item, matter }: SetupArrivalContract) => {
  const { width } = useWindowDimensions();
  const [clock] = useState(() => new Animated.Value(0));
  // On a short screen the item waits lower, over the matter instead of over
  // the header above the picture.
  const [room, setRoom] = useState(SETUP_ARRIVAL_WAIT_PX);
  const wait = Math.min(SETUP_ARRIVAL_WAIT_PX, room);
  useExternalSyncEffect(() => {
    let mounted = true;
    const film = Animated.timing(clock, {
      duration: FILM_MS,
      easing: (progress) => progress,
      toValue: FILM_MS,
      useNativeDriver: true,
    });
    const show = (reduced: boolean) => {
      if (!mounted) {
        return;
      }
      if (reduced) {
        clock.setValue(FILM_MS);
      } else {
        film.start();
      }
    };
    AccessibilityInfo.isReduceMotionEnabled()
      .then(show)
      .catch((error: unknown) => {
        // The setting only chooses how the picture arrives: without an answer
        // it stands finished, which is right for everyone.
        error satisfies unknown;
        show(true);
      });
    return () => {
      mounted = false;
      film.stop();
    };
  }, [clock]);

  /** Runs from `from` to `to` over one moment of the film. */
  const over = (
    moment: keyof typeof SETUP_ARRIVAL_FILM,
    from: number,
    to: number,
  ) => {
    const { delay, duration } = SETUP_ARRIVAL_FILM[moment];
    return clock.interpolate({
      easing: Easing.bezier(0.5, 0, 0.2, 1),
      extrapolate: "clamp",
      inputRange: [delay, delay + duration],
      outputRange: [from, to],
    });
  };

  return (
    <View
      className="absolute inset-x-6 top-0 bottom-0 items-center justify-center"
      style={{ paddingBottom: SETUP_ARRIVAL_NOTICE_PX }}
    >
      <View
        className="w-full max-w-90"
        onLayout={({ nativeEvent }) => {
          setRoom(Math.max(0, nativeEvent.layout.y));
        }}
        style={{ transform: [{ scale: Math.max(1, width / DRAWN_FOR_WIDTH) }] }}
      >
        <SetupSurface
          className={`overflow-hidden ${SETUP_ARRIVAL_EDGE_CLASS_NAME}`}
        >
          <View className="h-12 flex-row items-center gap-3 px-4">
            <MatterIcon
              matter={{ color: null, id: matter, name: matter }}
              size={24}
            />
            <Text className="flex-1" numberOfLines={1} variant="label">
              {matter}
            </Text>
          </View>
          <Animated.View style={{ opacity: over("land", 0, 1) }}>
            <View className="border-border bg-info/12 border-t">
              <Item {...item} />
            </View>
          </Animated.View>
          <View className="border-border h-13 flex-row items-center gap-3 border-t px-4">
            <View className="size-8 items-center justify-center">
              <DocumentMark kind="word" size={24} />
            </View>
            <Text
              className="flex-1"
              ellipsizeMode="middle"
              numberOfLines={1}
              variant="label"
            >
              {`${matter}.docx`}
            </Text>
          </View>
        </SetupSurface>
        <Animated.View
          style={{
            left: 0,
            opacity: clock.interpolate({
              extrapolate: "clamp",
              inputRange: [
                SETUP_ARRIVAL_FILM.land.delay,
                SETUP_ARRIVAL_FILM.drop.delay +
                  SETUP_ARRIVAL_FILM.drop.duration,
              ],
              outputRange: [1, 0],
            }),
            position: "absolute",
            right: 0,
            top: -wait,
            transform: [
              { translateY: over("drop", 0, wait + SETUP_ARRIVAL_ROW_PX) },
            ],
          }}
        >
          <SetupSurface className={SETUP_ARRIVAL_EDGE_CLASS_NAME}>
            <Item {...item} />
          </SetupSurface>
        </Animated.View>
        <Animated.View
          style={{
            bottom: -SETUP_ARRIVAL_NOTICE_PX,
            end: -8,
            opacity: over("notice", 0, 1),
            position: "absolute",
            transform: [{ translateY: over("notice", 12, 0) }],
          }}
        >
          <SetupDone className={SETUP_ARRIVAL_EDGE_CLASS_NAME} label={done} />
        </Animated.View>
      </View>
    </View>
  );
};

const Item = ({ detail, kind, title }: SetupArrivalContract["item"]) => {
  const muted = useCSSVariable("--color-muted-foreground");
  return (
    <View className="h-14 flex-row items-center gap-3 px-4">
      <View className="size-8 items-center justify-center">
        {kind === "email" ? (
          <MailIcon
            {...(typeof muted === "string" ? { color: muted } : {})}
            size={20}
          />
        ) : (
          <DocumentMark kind="pdf" size={24} />
        )}
      </View>
      <View className="flex-1">
        <Text numberOfLines={1} variant="label">
          {title}
        </Text>
        <Text className="text-xs" numberOfLines={1} variant="caption">
          {detail}
        </Text>
      </View>
    </View>
  );
};
