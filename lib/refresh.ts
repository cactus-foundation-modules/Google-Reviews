// One pull from Google, start to finish. Shared by the nightly job and the
// settings tab's "Fetch reviews now" button, so both behave identically.

import { fetchPlaceWithReviews, GooglePlacesError, type FetchedPlace } from '@/modules/google-reviews/lib/google-places'
import {
  BusinessProfileError,
  fetchOwnerReviews,
  getOwnerLocation,
  refreshOwnerAccessToken,
} from '@/modules/google-reviews/lib/business-profile'
import {
  getApiKey,
  getOwnerCredentials,
  getPlaceId,
  getSource,
  recordFetchError,
  saveFetchedPlace,
} from '@/modules/google-reviews/lib/store'

export type RefreshResult =
  | { ok: true; reviewCount: number }
  | { ok: false; skipped: boolean; error: string }

type Pull = { ok: true; place: FetchedPlace } | { ok: false; skipped: true; error: string }

async function pullFromMaps(): Promise<Pull> {
  const [apiKey, placeId] = await Promise.all([getApiKey(), getPlaceId()])
  // Not set up yet is not a failure worth recording: there is nothing to fix
  // until the owner has filled the settings in.
  if (!apiKey) return { ok: false, skipped: true, error: 'Add a Google API key first.' }
  if (!placeId) return { ok: false, skipped: true, error: 'Choose your business first.' }
  return { ok: true, place: await fetchPlaceWithReviews(apiKey, placeId) }
}

async function pullFromBusinessProfile(): Promise<Pull> {
  const credentials = await getOwnerCredentials()
  if (!credentials.clientId || !credentials.clientSecret) {
    return { ok: false, skipped: true, error: 'Save your Google OAuth client ID and secret first.' }
  }
  if (!credentials.refreshToken) return { ok: false, skipped: true, error: 'Connect your Google account first.' }
  if (!credentials.locationName) return { ok: false, skipped: true, error: 'Choose your Business Profile listing first.' }

  const accessToken = await refreshOwnerAccessToken({
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    refreshToken: credentials.refreshToken,
  })
  const location = await getOwnerLocation(accessToken, credentials.locationName)
  return { ok: true, place: await fetchOwnerReviews(accessToken, location) }
}

export async function refreshReviews(): Promise<RefreshResult> {
  try {
    const source = await getSource()
    const pull = source === 'owner' ? await pullFromBusinessProfile() : await pullFromMaps()
    if (!pull.ok) return pull
    await saveFetchedPlace(pull.place)
    return { ok: true, reviewCount: pull.place.reviews.length }
  } catch (error) {
    const fromGoogle = error instanceof GooglePlacesError || error instanceof BusinessProfileError
    const message = fromGoogle
      ? error.message
      : 'Something went wrong saving the reviews. The ones already on the site have been left alone.'
    if (!fromGoogle) console.error('[google-reviews] refresh failed', error)
    await recordFetchError(message).catch((recordError: unknown) => {
      console.error('[google-reviews] could not record the failure', recordError)
    })
    return { ok: false, skipped: false, error: message }
  }
}
