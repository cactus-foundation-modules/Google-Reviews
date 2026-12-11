// Reads and writes the module's two tables. Server only.
//
// Repository pattern: every SQL statement this module runs lives in this file,
// so the routes and the block's server render talk in typed objects and never
// in rows.

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db/prisma'
import { encryptSecret, tryDecryptSecret } from '@/lib/crypto/secrets'
import { getSiteUrlOrNull } from '@/lib/config/env'
import type { FetchedPlace, FetchedReview } from '@/modules/google-reviews/lib/google-places'
import { buildOwnerRedirectUri } from '@/modules/google-reviews/lib/business-profile'
import {
  normaliseMinRating,
  normalisePlaceId,
  normaliseSource,
  type AdminReview,
  type OwnerLocation,
  type ReviewSource,
  type AdminSettings,
  type PlaceSummary,
  type PublicReview,
  type ReviewsPayload,
} from '@/modules/google-reviews/lib/types'

interface SettingsRow {
  api_key_encrypted: string | null
  place_id: string | null
  place_name: string | null
  place_maps_url: string | null
  place_rating: Prisma.Decimal | number | null
  place_rating_count: number | null
  min_rating: number
  require_text: boolean
  keep_history: boolean
  last_fetched_at: Date | null
  last_error: string | null
  source: string
  oauth_client_id: string | null
  oauth_client_secret_encrypted: string | null
  oauth_refresh_token_encrypted: string | null
  oauth_account_email: string | null
  gbp_location_name: string | null
  gbp_location_title: string | null
}

interface ReviewRow {
  id: string
  author_name: string
  author_url: string | null
  author_photo_url: string | null
  rating: number
  text: string
  published_at: Date | null
  relative_time: string | null
  review_url: string | null
  hidden: boolean
  first_seen_at: Date
  last_seen_at: Date
}

const EMPTY_SUMMARY: PlaceSummary = { placeId: null, name: null, mapsUrl: null, rating: null, ratingCount: null }

async function readSettingsRow(): Promise<SettingsRow | null> {
  const rows = await prisma.$queryRaw<SettingsRow[]>`
    SELECT "api_key_encrypted", "place_id", "place_name", "place_maps_url", "place_rating",
           "place_rating_count", "min_rating", "require_text", "keep_history",
           "last_fetched_at", "last_error", "source", "oauth_client_id",
           "oauth_client_secret_encrypted", "oauth_refresh_token_encrypted",
           "oauth_account_email", "gbp_location_name", "gbp_location_title"
    FROM "grv_settings" WHERE "id" = 'singleton'
  `
  return rows[0] ?? null
}

// numeric arrives from a raw query as Prisma.Decimal, not a number.
function decimalToNumber(value: Prisma.Decimal | number | null): number | null {
  if (value === null) return null
  const asNumber = typeof value === 'number' ? value : value.toNumber()
  return Number.isFinite(asNumber) ? asNumber : null
}

function summaryOf(row: SettingsRow | null): PlaceSummary {
  if (!row) return EMPTY_SUMMARY
  return {
    placeId: row.place_id,
    name: row.place_name,
    mapsUrl: row.place_maps_url,
    rating: decimalToNumber(row.place_rating),
    ratingCount: row.place_rating_count,
  }
}

function toPublicReview(row: ReviewRow): PublicReview {
  return {
    id: row.id,
    authorName: row.author_name,
    authorUrl: row.author_url,
    authorPhotoUrl: row.author_photo_url,
    rating: row.rating,
    text: row.text,
    publishedAt: row.published_at ? row.published_at.toISOString() : null,
    relativeTime: row.relative_time,
    reviewUrl: row.review_url,
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getAdminSettings(): Promise<AdminSettings> {
  const row = await readSettingsRow()
  const siteUrl = getSiteUrlOrNull()
  return {
    source: normaliseSource(row?.source),
    owner: {
      clientId: row?.oauth_client_id ?? '',
      hasClientSecret: !!row?.oauth_client_secret_encrypted,
      connected: !!row?.oauth_refresh_token_encrypted,
      accountEmail: row?.oauth_account_email ?? null,
      locationName: row?.gbp_location_name ?? null,
      locationTitle: row?.gbp_location_title ?? null,
      redirectUri: siteUrl ? buildOwnerRedirectUri(siteUrl) : null,
    },
    hasApiKey: !!row?.api_key_encrypted,
    placeId: row?.place_id ?? '',
    minRating: normaliseMinRating(row?.min_rating),
    requireText: row?.require_text ?? false,
    keepHistory: row?.keep_history ?? false,
    lastFetchedAt: row?.last_fetched_at ? row.last_fetched_at.toISOString() : null,
    lastError: row?.last_error ?? null,
    summary: summaryOf(row),
  }
}

/**
 * The decrypted API key, or null. tryDecryptSecret rather than decryptSecret: a
 * restored backup can carry ciphertext written under another install's key, and
 * "this install cannot read that" is a missing key, not a crash.
 */
export async function getApiKey(): Promise<string | null> {
  const row = await readSettingsRow()
  return tryDecryptSecret(row?.api_key_encrypted ?? null)
}

export async function getPlaceId(): Promise<string | null> {
  const row = await readSettingsRow()
  return normalisePlaceId(row?.place_id)
}

export async function getSource(): Promise<ReviewSource> {
  const row = await readSettingsRow()
  return normaliseSource(row?.source)
}

/** The owner's OAuth client, decrypted, or null until both halves are saved. */
export async function getOwnerClient(): Promise<{ clientId: string; clientSecret: string } | null> {
  const row = await readSettingsRow()
  const clientSecret = tryDecryptSecret(row?.oauth_client_secret_encrypted ?? null)
  const clientId = row?.oauth_client_id?.trim()
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

/** Everything a Business Profile pull needs, decrypted. Missing pieces come back null. */
export async function getOwnerCredentials(): Promise<{
  clientId: string | null
  clientSecret: string | null
  refreshToken: string | null
  locationName: string | null
}> {
  const row = await readSettingsRow()
  return {
    clientId: row?.oauth_client_id?.trim() || null,
    clientSecret: tryDecryptSecret(row?.oauth_client_secret_encrypted ?? null),
    refreshToken: tryDecryptSecret(row?.oauth_refresh_token_encrypted ?? null),
    locationName: row?.gbp_location_name ?? null,
  }
}

/** Stores a completed Google sign-in. */
export async function saveOwnerConnection(refreshToken: string, accountEmail: string | null): Promise<void> {
  const encrypted = encryptSecret(refreshToken)
  await prisma.$executeRaw`INSERT INTO "grv_settings" ("id") VALUES ('singleton') ON CONFLICT ("id") DO NOTHING`
  await prisma.$executeRaw`
    UPDATE "grv_settings"
    SET "oauth_refresh_token_encrypted" = ${encrypted}, "oauth_account_email" = ${accountEmail},
        "last_error" = NULL, "updated_at" = CURRENT_TIMESTAMP
    WHERE "id" = 'singleton'
  `
}

/**
 * Points the module at one Business Profile listing. Its Maps place ID goes
 * through the same path as a searched-for business, so choosing a different
 * listing clears the old one's reviews exactly as changing business always has.
 */
export async function setOwnerLocation(location: OwnerLocation): Promise<void> {
  if (!location.placeId) throw new Error('listing has no place ID')
  await updateSettings({ placeId: location.placeId })
  await prisma.$executeRaw`
    UPDATE "grv_settings"
    SET "gbp_location_name" = ${location.name}, "gbp_location_title" = ${location.title},
        "updated_at" = CURRENT_TIMESTAMP
    WHERE "id" = 'singleton'
  `
}

export interface SettingsPatch {
  apiKey?: string
  clearApiKey?: boolean
  placeId?: string
  minRating?: number
  requireText?: boolean
  keepHistory?: boolean
  source?: ReviewSource
  oauthClientId?: string
  oauthClientSecret?: string
  /** Forget the sign-in and the chosen listing. The OAuth client itself stays. */
  disconnectOwner?: boolean
}

export async function updateSettings(patch: SettingsPatch): Promise<void> {
  // One column at a time: every value is optional, and a tagged template cannot
  // assemble a SET list without giving up the parameterisation that keeps it safe.
  await prisma.$executeRaw`INSERT INTO "grv_settings" ("id") VALUES ('singleton') ON CONFLICT ("id") DO NOTHING`

  if (patch.clearApiKey) {
    await prisma.$executeRaw`UPDATE "grv_settings" SET "api_key_encrypted" = NULL, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'singleton'`
  } else if (patch.apiKey && patch.apiKey.trim()) {
    const encrypted = encryptSecret(patch.apiKey.trim())
    await prisma.$executeRaw`UPDATE "grv_settings" SET "api_key_encrypted" = ${encrypted}, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'singleton'`
  }

  if (patch.placeId !== undefined) {
    const placeId = normalisePlaceId(patch.placeId)
    const current = await getPlaceId()
    if (placeId !== current) {
      // A different business: everything known about the old one goes, so its
      // reviews can never turn up under the new one's name.
      await prisma.$transaction([
        prisma.$executeRaw`DELETE FROM "grv_reviews"`,
        prisma.$executeRaw`
          UPDATE "grv_settings"
          SET "place_id" = ${placeId}, "place_name" = NULL, "place_maps_url" = NULL,
              "place_rating" = NULL, "place_rating_count" = NULL, "last_fetched_at" = NULL,
              "last_error" = NULL, "updated_at" = CURRENT_TIMESTAMP
          WHERE "id" = 'singleton'
        `,
      ])
    }
  }

  if (patch.minRating !== undefined) {
    const minRating = normaliseMinRating(patch.minRating)
    await prisma.$executeRaw`UPDATE "grv_settings" SET "min_rating" = ${minRating}, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'singleton'`
  }
  if (patch.requireText !== undefined) {
    await prisma.$executeRaw`UPDATE "grv_settings" SET "require_text" = ${patch.requireText}, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'singleton'`
  }
  if (patch.keepHistory !== undefined) {
    await prisma.$executeRaw`UPDATE "grv_settings" SET "keep_history" = ${patch.keepHistory}, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'singleton'`
  }
  if (patch.source !== undefined) {
    const source = normaliseSource(patch.source)
    await prisma.$executeRaw`UPDATE "grv_settings" SET "source" = ${source}, "last_error" = NULL, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'singleton'`
  }

  // A refresh token belongs to the OAuth client that issued it, so a new client
  // ID or secret ends the old sign-in: keeping it would fail on the next pull
  // with an error that points nowhere near the cause.
  let ownerClientChanged = false
  if (patch.oauthClientId !== undefined) {
    const clientId = patch.oauthClientId.trim() || null
    const row = await readSettingsRow()
    if ((row?.oauth_client_id ?? null) !== clientId) {
      ownerClientChanged = true
      await prisma.$executeRaw`UPDATE "grv_settings" SET "oauth_client_id" = ${clientId}, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'singleton'`
    }
  }
  if (patch.oauthClientSecret && patch.oauthClientSecret.trim()) {
    ownerClientChanged = true
    const encrypted = encryptSecret(patch.oauthClientSecret.trim())
    await prisma.$executeRaw`UPDATE "grv_settings" SET "oauth_client_secret_encrypted" = ${encrypted}, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'singleton'`
  }
  if (patch.disconnectOwner || ownerClientChanged) {
    await prisma.$executeRaw`
      UPDATE "grv_settings"
      SET "oauth_refresh_token_encrypted" = NULL, "oauth_account_email" = NULL,
          "gbp_location_name" = NULL, "gbp_location_title" = NULL, "updated_at" = CURRENT_TIMESTAMP
      WHERE "id" = 'singleton'
    `
  }
}

// ---------------------------------------------------------------------------
// A pull from Google
// ---------------------------------------------------------------------------

function upsertReview(placeId: string, review: FetchedReview): Prisma.PrismaPromise<number> {
  return prisma.$executeRaw`
    INSERT INTO "grv_reviews" (
      "id", "place_id", "author_name", "author_url", "author_photo_url", "rating", "text",
      "language_code", "published_at", "relative_time", "review_url", "first_seen_at", "last_seen_at"
    ) VALUES (
      ${review.id}, ${placeId}, ${review.authorName}, ${review.authorUrl}, ${review.authorPhotoUrl},
      ${review.rating}, ${review.text}, ${review.languageCode}, ${review.publishedAt},
      ${review.relativeTime}, ${review.reviewUrl}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
    )
    ON CONFLICT ("id") DO UPDATE SET
      "place_id" = EXCLUDED."place_id",
      "author_name" = EXCLUDED."author_name",
      "author_url" = EXCLUDED."author_url",
      "author_photo_url" = EXCLUDED."author_photo_url",
      "rating" = EXCLUDED."rating",
      "text" = EXCLUDED."text",
      "language_code" = EXCLUDED."language_code",
      "published_at" = EXCLUDED."published_at",
      "relative_time" = EXCLUDED."relative_time",
      "review_url" = EXCLUDED."review_url",
      "last_seen_at" = CURRENT_TIMESTAMP
  `
}

/**
 * Stores a successful pull: the business summary, every review Google sent,
 * and - unless the owner keeps history - lets go of the reviews it did not.
 * One transaction, so a visitor never sees half of one pull and half of another.
 */
export async function saveFetchedPlace(place: FetchedPlace): Promise<void> {
  const row = await readSettingsRow()
  const keepHistory = row?.keep_history ?? false
  const keptIds = place.reviews.map((review) => review.id)

  // Each source names a review its own way - Google Maps "places/...", the
  // Business Profile "accounts/..." - so one review fetched both ways is two
  // rows. A pull from one source replaces whatever the other left behind, and
  // first carries over the owner's "hide" onto the same review under its new
  // name: same reviewer, same stars, posted within a couple of minutes.
  const ownPrefix = place.reviews[0]?.id.startsWith('accounts/') ? 'accounts/%' : 'places/%'
  const otherPrefix = ownPrefix === 'accounts/%' ? 'places/%' : 'accounts/%'

  const statements: Prisma.PrismaPromise<number>[] = [
    // Anything left over from another business goes whatever the history setting says.
    prisma.$executeRaw`DELETE FROM "grv_reviews" WHERE "place_id" <> ${place.placeId}`,
    ...place.reviews.map((review) => upsertReview(place.placeId, review)),
  ]
  if (place.reviews.length > 0) {
    statements.push(
      prisma.$executeRaw`
        UPDATE "grv_reviews" AS fresh SET "hidden" = true
        FROM "grv_reviews" AS old
        WHERE old."hidden" = true AND old."id" LIKE ${otherPrefix} AND fresh."id" LIKE ${ownPrefix}
          AND fresh."author_name" = old."author_name" AND fresh."rating" = old."rating"
          AND fresh."published_at" IS NOT NULL AND old."published_at" IS NOT NULL
          AND abs(extract(epoch FROM (fresh."published_at" - old."published_at"))) < 180
      `,
      prisma.$executeRaw`DELETE FROM "grv_reviews" WHERE "id" LIKE ${otherPrefix}`,
    )
  }
  if (!keepHistory) {
    statements.push(
      keptIds.length > 0
        ? prisma.$executeRaw`DELETE FROM "grv_reviews" WHERE "place_id" = ${place.placeId} AND "id" <> ALL(${keptIds}::text[])`
        : prisma.$executeRaw`DELETE FROM "grv_reviews" WHERE "place_id" = ${place.placeId}`,
    )
  }
  statements.push(prisma.$executeRaw`
    UPDATE "grv_settings"
    SET "place_name" = ${place.name}, "place_maps_url" = ${place.mapsUrl},
        "place_rating" = ${place.rating}, "place_rating_count" = ${place.ratingCount},
        "last_fetched_at" = CURRENT_TIMESTAMP, "last_error" = NULL, "updated_at" = CURRENT_TIMESTAMP
    WHERE "id" = 'singleton'
  `)
  await prisma.$transaction(statements)
}

/** Records why a pull failed. The reviews already stored stay where they are. */
export async function recordFetchError(message: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "grv_settings" SET "last_error" = ${message.slice(0, 1000)}, "updated_at" = CURRENT_TIMESTAMP
    WHERE "id" = 'singleton'
  `
}

// ---------------------------------------------------------------------------
// Reviews
// ---------------------------------------------------------------------------

export async function listAdminReviews(): Promise<AdminReview[]> {
  const rows = await prisma.$queryRaw<ReviewRow[]>`
    SELECT "id", "author_name", "author_url", "author_photo_url", "rating", "text", "published_at",
           "relative_time", "review_url", "hidden", "first_seen_at", "last_seen_at"
    FROM "grv_reviews"
    ORDER BY "published_at" DESC NULLS LAST, "first_seen_at" DESC
  `
  return rows.map((row) => ({
    ...toPublicReview(row),
    hidden: row.hidden,
    firstSeenAt: row.first_seen_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
  }))
}

/** True when a review with that id existed to be changed. */
export async function setReviewHidden(reviewId: string, hidden: boolean): Promise<boolean> {
  const changed = await prisma.$executeRaw`UPDATE "grv_reviews" SET "hidden" = ${hidden} WHERE "id" = ${reviewId}`
  return changed > 0
}

/**
 * Everything a visitor may see: the business summary and the reviews that pass
 * the site-wide rules (not hidden, at or above the star floor, words if words
 * are required). A block narrows this further; it can never widen it.
 *
 * Fails soft to an empty payload: a block on a page must never take the page
 * down because this module's tables are missing or the database blinked.
 */
export async function getPublicPayload(): Promise<ReviewsPayload> {
  try {
    const row = await readSettingsRow()
    if (!row) return { summary: EMPTY_SUMMARY, reviews: [], readAt: Date.now() }
    const minRating = normaliseMinRating(row.min_rating)
    const rows = await prisma.$queryRaw<ReviewRow[]>`
      SELECT "id", "author_name", "author_url", "author_photo_url", "rating", "text", "published_at",
             "relative_time", "review_url", "hidden", "first_seen_at", "last_seen_at"
      FROM "grv_reviews"
      WHERE "hidden" = false
        AND "rating" >= ${minRating}
        AND (${row.require_text} = false OR length(btrim("text")) > 0)
      ORDER BY "published_at" DESC NULLS LAST, "first_seen_at" DESC
    `
    return { summary: summaryOf(row), reviews: rows.map(toPublicReview), readAt: Date.now() }
  } catch (error) {
    console.error('[google-reviews] could not read reviews', error)
    return { summary: EMPTY_SUMMARY, reviews: [], readAt: Date.now() }
  }
}
