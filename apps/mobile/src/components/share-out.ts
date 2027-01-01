import { Platform, Share } from "react-native";
import type { ShareContent } from "react-native";

/**
 * Hands something to another app and says whether one is known to have it.
 * Only iOS tells: Android answers the same when the person closes the sheet,
 * so nothing shared there counts as being anywhere else.
 */
export const shareOut = async (content: ShareContent): Promise<boolean> => {
  const { action } = await Share.share(content);
  return Platform.OS === "ios" && action === Share.sharedAction;
};
