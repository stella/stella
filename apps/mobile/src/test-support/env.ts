import { panic } from "better-result";

const port = Number(process.env.EXPO_PUBLIC_STELLA_DRAFT_PORT);
if (!__DEV__ || !Number.isInteger(port) || port < 1024 || port > 65_535) {
  panic("Expected an iOS development fixture port");
}
export const origin = `http://127.0.0.1:${String(port)}`;
