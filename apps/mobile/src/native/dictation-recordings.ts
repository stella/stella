import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";

import { clearOnce } from "@/state/leftover-recordings";

/** Where the recorder (expo-audio) puts a recording, inside the app's cache. */
const RECORDER_FOLDER = Platform.OS === "ios" ? "ExpoAudio" : "Audio";

/**
 * Deletes the recordings an earlier run left, as when the system ended the
 * app while it recorded. Runs as the app opens, before any field records.
 */
export const clearLeftoverRecordings = clearOnce(() => {
  const folder = new Directory(Paths.cache, RECORDER_FOLDER);
  return folder.exists
    ? folder.list().filter((entry) => entry instanceof File)
    : [];
});
