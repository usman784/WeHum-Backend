-- Programs are a future feature: take every live program (the demo "7 Days of Calm") offline. Rows are kept.
UPDATE "programs" SET "status" = 'draft' WHERE "status" = 'live';
