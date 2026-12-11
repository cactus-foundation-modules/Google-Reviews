-- Google Reviews: a second place to get reviews from - the owner's own Google
-- Business Profile, signed in to with Google. Google Maps (the Places API) only
-- ever hands over five reviews, picked by Google; the Business Profile hands
-- over every one, newest first, but only to the listing's owner.
-- All DDL is idempotent so run-module-migrations can safely re-apply it.

ALTER TABLE "grv_settings" ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'places';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'grv_settings_source_check') THEN
    ALTER TABLE "grv_settings" ADD CONSTRAINT "grv_settings_source_check" CHECK ("source" IN ('places', 'owner'));
  END IF;
END $$;

-- The owner's own Google Cloud OAuth client. The secret is encrypted at rest;
-- the "_encrypted" suffix is what core's key rotation looks for.
ALTER TABLE "grv_settings" ADD COLUMN IF NOT EXISTS "oauth_client_id" TEXT;
ALTER TABLE "grv_settings" ADD COLUMN IF NOT EXISTS "oauth_client_secret_encrypted" TEXT;
-- What the sign-in hands back. Only the long-lived refresh token is kept: an
-- access token lasts an hour and a pull is once a day, so a fresh one is asked
-- for on each pull rather than stored.
ALTER TABLE "grv_settings" ADD COLUMN IF NOT EXISTS "oauth_refresh_token_encrypted" TEXT;
-- Shown as "Connected as ..." and nothing else.
ALTER TABLE "grv_settings" ADD COLUMN IF NOT EXISTS "oauth_account_email" TEXT;
-- The chosen listing, as the Business Profile names it
-- ("accounts/<id>/locations/<id>"), and its title for the settings tab.
-- The listing's Maps place ID goes in the existing "place_id" column, so the
-- "leave a review" link and the block work the same whichever source is on.
ALTER TABLE "grv_settings" ADD COLUMN IF NOT EXISTS "gbp_location_name" TEXT;
ALTER TABLE "grv_settings" ADD COLUMN IF NOT EXISTS "gbp_location_title" TEXT;
