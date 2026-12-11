// /api/m/google-reviews/admin/owner/locations
//   GET  - the Business Profile listings the connected account can manage
//   POST - choose one of them ({ name }) as the listing to pull reviews from
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { errorResponse } from '@/lib/utils'
import { refuseUnlessManager } from '@/modules/google-reviews/lib/admin-guard'
import {
  BusinessProfileError,
  isOwnerLocationName,
  listOwnerLocations,
  refreshOwnerAccessToken,
} from '@/modules/google-reviews/lib/business-profile'
import { getAdminSettings, getOwnerCredentials, listAdminReviews, setOwnerLocation } from '@/modules/google-reviews/lib/store'
import type { OwnerLocation } from '@/modules/google-reviews/lib/types'

type Listed = { ok: true; locations: OwnerLocation[] } | { ok: false; response: Response }

async function listForConnectedAccount(): Promise<Listed> {
  const credentials = await getOwnerCredentials()
  if (!credentials.clientId || !credentials.clientSecret || !credentials.refreshToken) {
    return { ok: false, response: errorResponse('Connect your Google account first.', 400) }
  }
  try {
    const accessToken = await refreshOwnerAccessToken({
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      refreshToken: credentials.refreshToken,
    })
    return { ok: true, locations: await listOwnerLocations(accessToken) }
  } catch (error) {
    if (error instanceof BusinessProfileError) return { ok: false, response: errorResponse(error.message, 502) }
    console.error('[google-reviews] could not list Business Profile listings', error)
    return { ok: false, response: errorResponse('Could not read your listings from Google.', 500) }
  }
}

export async function GET() {
  const refusal = await refuseUnlessManager()
  if (refusal) return refusal
  const listed = await listForConnectedAccount()
  if (!listed.ok) return listed.response
  return NextResponse.json({ locations: listed.locations })
}

const Body = z.object({ name: z.string().max(200) })

export async function POST(request: NextRequest) {
  const refusal = await refuseUnlessManager()
  if (refusal) return refusal

  const parsed = Body.safeParse(await request.json().catch(() => null))
  if (!parsed.success || !isOwnerLocationName(parsed.data.name)) return errorResponse('That is not a listing name.', 400)

  // Read back from Google rather than trusting what the browser sent: the
  // listing must be one this account manages, and its place ID comes from Google.
  const listed = await listForConnectedAccount()
  if (!listed.ok) return listed.response
  const location = listed.locations.find((candidate) => candidate.name === parsed.data.name)
  if (!location) return errorResponse('The connected Google account does not manage that listing.', 404)
  if (!location.placeId) {
    return errorResponse('Google has not linked that listing to a place on Google Maps yet. Try again once it shows on Maps.', 409)
  }

  try {
    await setOwnerLocation(location)
  } catch (error) {
    console.error('[google-reviews] could not save the chosen listing', error)
    return errorResponse('That listing could not be saved.', 500)
  }
  const [settings, reviews] = await Promise.all([getAdminSettings(), listAdminReviews()])
  return NextResponse.json({ settings, reviews })
}
