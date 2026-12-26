SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL statement_timeout = '5s';--> statement-breakpoint

-- Every chat turn has a position: the insert trigger
-- `chat_turns_assign_ordinal` gives one to each new turn, and the online repair
-- `chat-turn-ordinals` numbered the turns stored before it. A database that
-- still holds an unnumbered turn refuses this step and changes nothing; the
-- repair of an earlier release numbers it. chat_threads.last_turn_ordinal
-- stays nullable: a thread that has stored no turn has given out no position.
-- squawk-ignore adding-not-nullable-field -- One scan of a table with a row per question asked; the timeouts above bound the lock.
ALTER TABLE "chat_turns" ALTER COLUMN "ordinal" SET NOT NULL;
