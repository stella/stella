/**
 * When the publisher last changed the notice a row's facts were read from:
 * one UTC instant with milliseconds, so the stored texts sort by time. Every
 * language version of an EU work states the date of the work's one notice.
 * Absent where the notice states none, or the row was parsed before it was
 * kept.
 */
export const NOTICE_MODIFIED_AT_METADATA_KEY = "noticeModifiedAt";
