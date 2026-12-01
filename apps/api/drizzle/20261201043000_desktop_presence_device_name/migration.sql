SET lock_timeout = '1s';--> statement-breakpoint
SET statement_timeout = '5s';--> statement-breakpoint

-- The computer's name a desktop reports with its presence. Additive: a
-- nullable column; existing rows keep null until their desktop reports one.
ALTER TABLE "desktop_presence" ADD COLUMN "device_name" varchar(64);
