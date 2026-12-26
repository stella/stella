/**
 * How long an email waits for its notification to be read in the app. The
 * wait is the job's own, kept in the queue, so a restart neither loses nor
 * restarts it.
 */
export const NOTIFICATION_EMAIL_DELAY_SECONDS = 120;
