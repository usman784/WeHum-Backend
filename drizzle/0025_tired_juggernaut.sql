ALTER TABLE "entitlements" ADD COLUMN "sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- backfill: an entitlement is sandbox when the newest RevenueCat event for that user came from the sandbox
UPDATE "entitlements" e SET "sandbox" = true WHERE (SELECT se.raw->'event'->>'environment' FROM "subscription_events" se WHERE se.user_id = e.user_id AND se.raw->'event'->>'environment' IS NOT NULL ORDER BY se.event_at DESC LIMIT 1) = 'SANDBOX';
