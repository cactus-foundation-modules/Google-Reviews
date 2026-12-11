// GET /api/m/google-reviews/admin/owner/start - begins the Google sign-in for
// the Business Profile source. Answers with the URL to send the browser to and
// sets the one-off state cookie the callback checks it against.
import { randomBytes } from 'crypto'
import { NextResponse } from 'next/server'
import { getSiteUrlOrNull } from '@/lib/config/env'
import { errorResponse } from '@/lib/utils'
import { refuseUnlessManager } from '@/modules/google-reviews/lib/admin-guard'
import { buildOwnerAuthUrl, buildOwnerRedirectUri, OWNER_STATE_COOKIE } from '@/modules/google-reviews/lib/business-profile'
import { getOwnerClient } from '@/modules/google-reviews/lib/store'

export async function GET() {
  const refusal = await refuseUnlessManager()
  if (refusal) return refusal

  const siteUrl = getSiteUrlOrNull()
  if (!siteUrl) return errorResponse('The site address is not set, so Google would have nowhere to send you back to.', 503)

  const client = await getOwnerClient()
  if (!client) return errorResponse('Save your Google OAuth client ID and secret first.', 400)

  const state = randomBytes(32).toString('hex')
  const response = NextResponse.json({
    authorizeUrl: buildOwnerAuthUrl({ clientId: client.clientId, redirectUri: buildOwnerRedirectUri(siteUrl), state }),
  })
  response.cookies.set(OWNER_STATE_COOKIE, state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 600,
    path: '/',
  })
  return response
}
