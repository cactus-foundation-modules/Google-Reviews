// Talks to Google Business Profile as the listing's owner. Server only.
//
// Why this exists alongside google-places.ts: the Places API hands any site at
// most five reviews, picked by Google's idea of relevance, so a new review can
// sit on Google for weeks without ever reaching the site. The Business Profile
// API hands the listing's owner every review, newest first. The price is a
// sign-in: the owner makes an OAuth client in their own Google Cloud project,
// asks Google for Business Profile API access, and connects once.
//
// Three Google services are involved, each its own API to switch on:
//   - My Business Account Management API: which accounts the person can manage
//   - My Business Business Information API: the listings in those accounts
//   - Google My Business API (v4): the reviews themselves
//
// Every response is checked with Zod before anything is read from it.

import { z } from 'zod'
import type { FetchedPlace, FetchedReview } from '@/modules/google-reviews/lib/google-places'
import { safeHttpsUrl } from '@/modules/google-reviews/lib/google-places'
import { normalisePlaceId, type OwnerLocation } from '@/modules/google-reviews/lib/types'

const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo'
const ACCOUNTS_URL = 'https://mybusinessaccountmanagement.googleapis.com/v1/accounts'
const INFO_BASE_URL = 'https://mybusinessbusinessinformation.googleapis.com/v1'
const REVIEWS_BASE_URL = 'https://mybusiness.googleapis.com/v4'
const REQUEST_TIMEOUT_MS = 15_000

/**
 * business.manage is the only scope the Business Profile APIs accept. `openid
 * email` only lets the settings tab say which Google account is connected.
 */
export const OWNER_SCOPE = 'openid email https://www.googleapis.com/auth/business.manage'

/**
 * Where Google sends the owner back after signing in. The owner pastes the full
 * URL (site address + this path) into their OAuth client as an "Authorised
 * redirect URI", so the start route, the callback and the settings tab must all
 * build it from this one constant: one stray character is a redirect_uri_mismatch.
 */
export const OWNER_CALLBACK_PATH = '/api/m/google-reviews/admin/owner/callback'
export const OWNER_STATE_COOKIE = 'cactus_grv_oauth_state'

/** Business Profile reviews come in pages of at most 50. */
const REVIEWS_PAGE_SIZE = 50
/**
 * A ceiling on one pull: 40 pages is 2,000 reviews, far beyond any business this
 * module is for, and stops a looping page token from running forever.
 */
const MAX_REVIEW_PAGES = 40
const MAX_LISTING_PAGES = 10

export function buildOwnerRedirectUri(siteUrl: string): string {
  return `${siteUrl.replace(/\/$/, '')}${OWNER_CALLBACK_PATH}`
}

export function buildOwnerAuthUrl(opts: { clientId: string; redirectUri: string; state: string }): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    response_type: 'code',
    redirect_uri: opts.redirectUri,
    scope: OWNER_SCOPE,
    state: opts.state,
    // Both are needed for a refresh token every time: without prompt=consent a
    // reconnect gets no refresh token and the connection dies an hour later.
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  })
  return `${AUTHORIZE_URL}?${params.toString()}`
}

/** Something went wrong talking to Google. `message` is written for the site owner. */
export class BusinessProfileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BusinessProfileError'
  }
}

// ---------------------------------------------------------------------------
// Sign-in tokens
// ---------------------------------------------------------------------------

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().optional(),
})

const TokenErrorSchema = z.object({
  error: z.string().optional(),
  error_description: z.string().optional(),
})

export interface OwnerTokens {
  accessToken: string
  /** Only on the first exchange; Google keeps the existing one on a refresh. */
  refreshToken: string | null
}

async function requestToken(body: URLSearchParams): Promise<OwnerTokens> {
  let response: Response
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new BusinessProfileError('Could not reach Google to sign in. It may be a passing network hiccup - try again in a minute.')
  }
  const json: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    // Google's error code only, never the body: a token response can echo the
    // client secret, and this message is stored and shown.
    const parsed = TokenErrorSchema.safeParse(json)
    const code = parsed.success ? parsed.data.error : undefined
    if (code === 'invalid_grant') {
      throw new BusinessProfileError(
        'Google has signed this site out. If it worked for about a week and then stopped, the OAuth consent screen is still in Testing - publish it to "In production", then connect again.',
      )
    }
    if (code === 'invalid_client' || code === 'unauthorized_client') {
      throw new BusinessProfileError('Google did not accept the OAuth client ID and secret. Check both are copied in full, then connect again.')
    }
    throw new BusinessProfileError(`Google would not sign this site in (${code ?? `error ${response.status}`}). Try connecting again.`)
  }
  const parsed = TokenResponseSchema.safeParse(json)
  if (!parsed.success) throw new BusinessProfileError('Google answered the sign-in, but not in a shape this module understands.')
  return { accessToken: parsed.data.access_token, refreshToken: parsed.data.refresh_token ?? null }
}

export function exchangeOwnerCode(opts: { clientId: string; clientSecret: string; redirectUri: string; code: string }): Promise<OwnerTokens> {
  return requestToken(new URLSearchParams({
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
    redirect_uri: opts.redirectUri,
    grant_type: 'authorization_code',
    code: opts.code,
  }))
}

export async function refreshOwnerAccessToken(opts: { clientId: string; clientSecret: string; refreshToken: string }): Promise<string> {
  const tokens = await requestToken(new URLSearchParams({
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
    refresh_token: opts.refreshToken,
    grant_type: 'refresh_token',
  }))
  return tokens.accessToken
}

/** Display only, so a failure is a null and never a failed connection. */
export async function fetchOwnerEmail(accessToken: string): Promise<string | null> {
  try {
    const response = await fetch(USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const parsed = z.object({ email: z.string().optional() }).safeParse(await response.json().catch(() => null))
    return parsed.success ? parsed.data.email ?? null : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Business Profile calls
// ---------------------------------------------------------------------------

const GoogleErrorSchema = z.object({
  error: z.object({
    code: z.number().optional(),
    message: z.string().optional(),
    status: z.string().optional(),
    details: z.array(z.object({ reason: z.string().optional() }).passthrough()).optional(),
  }),
})

/** Which of the three APIs a call belongs to, so an error can name the one to switch on. */
type ApiName = 'My Business Account Management API' | 'My Business Business Information API' | 'Google My Business API'

/**
 * Turns Google's error into something the owner can act on. The two that catch
 * almost everyone: an API left switched off (403 SERVICE_DISABLED), and a project
 * Google has not yet approved for Business Profile access, which shows up as a
 * quota of zero (429).
 */
export function describeBusinessProfileError(status: number, body: unknown, api: ApiName): string {
  const parsed = GoogleErrorSchema.safeParse(body)
  const error = parsed.success ? parsed.data.error : undefined
  const reasons = (error?.details ?? []).map((detail) => detail.reason ?? '')
  const detail = error?.message ? ` Google said: "${error.message}"` : ''
  if (status === 401) return 'Google has signed this site out. Connect your Google account again.'
  if (reasons.includes('SERVICE_DISABLED') || /has not been used|is disabled/i.test(error?.message ?? '')) {
    return `The ${api} is switched off in your Google Cloud project. Switch it on under APIs & Services, Library, wait a few minutes, then try again.`
  }
  if (status === 429) {
    return `Google has not given your Google Cloud project any Business Profile allowance yet. New projects start at zero until Google approves the Business Profile API access request - that can take a few days.${detail}`
  }
  if (status === 403) {
    return `Google says the connected account cannot manage that listing. Connect with an account that is an owner or manager of the Business Profile.${detail}`
  }
  if (status === 404) return `Google could not find that listing any more. Choose it again from the list.${detail}`
  return `Google could not be reached properly (error ${status}).${detail}`
}

async function callGoogle(url: string, accessToken: string, api: ApiName): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new BusinessProfileError('Could not reach Google. It may be a passing network hiccup - try again in a minute.')
  }
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new BusinessProfileError(describeBusinessProfileError(response.status, body, api))
  return body
}

const AccountsSchema = z.object({
  accounts: z.array(z.object({ name: z.string().min(1), accountName: z.string().optional() })).optional(),
  nextPageToken: z.string().optional(),
})

const LocationSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  storefrontAddress: z
    .object({ locality: z.string().optional(), postalCode: z.string().optional() })
    .passthrough()
    .optional(),
  metadata: z
    .object({ placeId: z.string().optional(), mapsUri: z.string().optional() })
    .passthrough()
    .optional(),
})

const LocationsSchema = z.object({
  locations: z.array(LocationSchema).optional(),
  nextPageToken: z.string().optional(),
})

// Account names are "accounts/<digits>", location names "locations/<digits>".
// Anything else is refused before it becomes part of a URL path.
const ACCOUNT_NAME_PATTERN = /^accounts\/[A-Za-z0-9_-]+$/
const LOCATION_NAME_PATTERN = /^locations\/[A-Za-z0-9_-]+$/
const FULL_LOCATION_PATTERN = /^accounts\/[A-Za-z0-9_-]+\/locations\/[A-Za-z0-9_-]+$/

/** True when a value is a listing name this module would send to Google. */
export function isOwnerLocationName(value: unknown): value is string {
  return typeof value === 'string' && FULL_LOCATION_PATTERN.test(value)
}

function toOwnerLocation(fullName: string, location: z.infer<typeof LocationSchema>): OwnerLocation {
  const address = [location.storefrontAddress?.locality, location.storefrontAddress?.postalCode].filter(Boolean).join(', ')
  return {
    name: fullName,
    title: location.title?.trim() || 'Unnamed listing',
    address,
    // Normalised the same way a pasted place ID is, so nothing odd reaches a URL.
    placeId: normalisePlaceId(location.metadata?.placeId),
    mapsUrl: safeHttpsUrl(location.metadata?.mapsUri),
  }
}

/** One listing, read fresh, so a pull always uses its current title and Maps place. */
export async function getOwnerLocation(accessToken: string, fullName: string): Promise<OwnerLocation> {
  if (!isOwnerLocationName(fullName)) throw new BusinessProfileError('That listing is not one this module recognises. Choose it again from the list.')
  // The Business Information API names a listing without its account.
  const locationPart = fullName.slice(fullName.indexOf('/locations/') + 1)
  const body = await callGoogle(`${INFO_BASE_URL}/${locationPart}?readMask=name,title,storefrontAddress,metadata`, accessToken, 'My Business Business Information API')
  const parsed = LocationSchema.safeParse(body)
  if (!parsed.success) throw new BusinessProfileError('Google answered, but not in a shape this module understands. Nothing was changed.')
  return toOwnerLocation(fullName, parsed.data)
}

function withPageToken(url: string, token: string | undefined): string {
  return token ? `${url}&pageToken=${encodeURIComponent(token)}` : url
}

/** Every listing the signed-in account can manage, across all its accounts. */
export async function listOwnerLocations(accessToken: string): Promise<OwnerLocation[]> {
  const accountNames: string[] = []
  let accountToken: string | undefined
  for (let page = 0; page < MAX_LISTING_PAGES; page++) {
    const parsed = AccountsSchema.safeParse(await callGoogle(withPageToken(`${ACCOUNTS_URL}?pageSize=20`, accountToken), accessToken, 'My Business Account Management API'))
    if (!parsed.success) throw new BusinessProfileError('Google answered, but not in a shape this module understands.')
    for (const account of parsed.data.accounts ?? []) {
      if (ACCOUNT_NAME_PATTERN.test(account.name)) accountNames.push(account.name)
    }
    accountToken = parsed.data.nextPageToken
    if (!accountToken) break
  }

  const locations: OwnerLocation[] = []
  for (const accountName of accountNames) {
    let locationToken: string | undefined
    for (let page = 0; page < MAX_LISTING_PAGES; page++) {
      const url = `${INFO_BASE_URL}/${accountName}/locations?readMask=name,title,storefrontAddress,metadata&pageSize=100`
      const parsed = LocationsSchema.safeParse(await callGoogle(withPageToken(url, locationToken), accessToken, 'My Business Business Information API'))
      if (!parsed.success) throw new BusinessProfileError('Google answered, but not in a shape this module understands.')
      for (const location of parsed.data.locations ?? []) {
        if (!LOCATION_NAME_PATTERN.test(location.name)) continue
        locations.push(toOwnerLocation(`${accountName}/${location.name}`, location))
      }
      locationToken = parsed.data.nextPageToken
      if (!locationToken) break
    }
  }
  return locations
}

const STAR_WORDS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 }

const ReviewSchema = z.object({
  name: z.string().min(1),
  reviewer: z
    .object({
      displayName: z.string().optional(),
      profilePhotoUrl: z.string().optional(),
      isAnonymous: z.boolean().optional(),
    })
    .optional(),
  starRating: z.string().optional(),
  comment: z.string().optional(),
  createTime: z.string().optional(),
  updateTime: z.string().optional(),
})

const ReviewsPageSchema = z.object({
  reviews: z.array(ReviewSchema).optional(),
  averageRating: z.number().optional(),
  totalReviewCount: z.number().optional(),
  nextPageToken: z.string().optional(),
})

/**
 * The words the reviewer actually wrote. Business Profile hands a review written
 * in another language back with Google's translation wrapped round it, in either
 * order: "(Translated by Google) ... (Original) ..." or "... (Translated by
 * Google) ...". A review is a quote, and a quote is what the person wrote.
 */
export function originalReviewText(comment: string | undefined): string {
  if (!comment) return ''
  const originalMarker = comment.indexOf('(Original)')
  if (originalMarker !== -1) return comment.slice(originalMarker + '(Original)'.length).trim()
  const translatedMarker = comment.indexOf('(Translated by Google)')
  if (translatedMarker > 0) return comment.slice(0, translatedMarker).trim()
  return comment.trim()
}

function parseTime(value: string | undefined): Date | null {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function toOwnerReview(review: z.infer<typeof ReviewSchema>, listingUrl: string | null): FetchedReview | null {
  const rating = STAR_WORDS[review.starRating ?? '']
  // STAR_RATING_UNSPECIFIED, or nothing at all: not a review this module can draw.
  if (!rating) return null
  const anonymous = review.reviewer?.isAnonymous === true
  return {
    id: review.name,
    authorName: (!anonymous && review.reviewer?.displayName?.trim()) || 'A Google user',
    // The Business Profile does not say who the reviewer is on Google, so there
    // is no profile to link to.
    authorUrl: null,
    authorPhotoUrl: anonymous ? null : safeHttpsUrl(review.reviewer?.profilePhotoUrl),
    rating,
    text: originalReviewText(review.comment),
    languageCode: null,
    // When it was first posted. updateTime moves when the reviewer edits it, but
    // "3 weeks ago" on a site means when it was written.
    publishedAt: parseTime(review.createTime) ?? parseTime(review.updateTime),
    relativeTime: null,
    // No link to a single review exists here either; the listing on Google
    // Maps, where every review is, is the nearest thing.
    reviewUrl: listingUrl,
  }
}

/** Every review on one listing, newest first, with the listing's overall rating. */
export async function fetchOwnerReviews(accessToken: string, location: OwnerLocation): Promise<FetchedPlace> {
  if (!isOwnerLocationName(location.name)) throw new BusinessProfileError('That listing is not one this module recognises. Choose it again from the list.')
  if (!location.placeId) {
    throw new BusinessProfileError('Google has not linked that listing to a place on Google Maps yet, so its reviews have nowhere to point. Try again once it shows on Maps.')
  }

  const reviews: FetchedReview[] = []
  let rating: number | null = null
  let ratingCount: number | null = null
  let pageToken: string | undefined
  for (let page = 0; page < MAX_REVIEW_PAGES; page++) {
    const url = `${REVIEWS_BASE_URL}/${location.name}/reviews?pageSize=${REVIEWS_PAGE_SIZE}&orderBy=${encodeURIComponent('updateTime desc')}`
    const parsed = ReviewsPageSchema.safeParse(await callGoogle(withPageToken(url, pageToken), accessToken, 'Google My Business API'))
    if (!parsed.success) throw new BusinessProfileError('Google answered, but not in a shape this module understands. Nothing was changed.')
    if (page === 0) {
      const average = parsed.data.averageRating
      rating = typeof average === 'number' && Number.isFinite(average) && average > 0 ? Math.round(average * 10) / 10 : null
      const total = parsed.data.totalReviewCount
      ratingCount = typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.round(total)) : null
    }
    for (const review of parsed.data.reviews ?? []) {
      const fetched = toOwnerReview(review, location.mapsUrl)
      if (fetched) reviews.push(fetched)
    }
    pageToken = parsed.data.nextPageToken
    if (!pageToken) break
  }

  return {
    placeId: location.placeId,
    name: location.title,
    mapsUrl: location.mapsUrl,
    rating,
    ratingCount,
    reviews,
  }
}
