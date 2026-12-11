// GET /api/m/google-reviews/admin/owner/callback - where Google sends the owner
// back after signing in. Swaps the one-off code for a refresh token, keeps it
// encrypted, and returns the owner to the settings tab with the outcome.
import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromCookie } from '@/lib/auth/session'
import { getSiteUrlOrNull } from '@/lib/config/env'
import { prisma } from '@/lib/db/prisma'
import { hasPermission } from '@/lib/permissions/check'
import { publicUrl } from '@/lib/security/public-origin'
import { MANAGE_PERMISSION } from '@/modules/google-reviews/lib/admin-guard'
import {
  BusinessProfileError,
  buildOwnerRedirectUri,
  exchangeOwnerCode,
  fetchOwnerEmail,
  OWNER_STATE_COOKIE,
} from '@/modules/google-reviews/lib/business-profile'
import { getOwnerClient, saveOwnerConnection } from '@/modules/google-reviews/lib/store'

async function backToSettings(request: NextRequest, outcome: string): Promise<NextResponse> {
  const config = await prisma.siteConfig.findUnique({ where: { id: 'singleton' }, select: { adminPath: true } })
  const adminPath = config?.adminPath ?? ''
  const response = NextResponse.redirect(publicUrl(request, `/${adminPath}/config?tab=google-reviews&owner=${outcome}`))
  response.cookies.delete(OWNER_STATE_COOKIE)
  return response
}

export async function GET(request: NextRequest) {
  const user = await getSessionFromCookie()
  if (!user) return NextResponse.redirect(publicUrl(request, '/'))
  // The same check as the start route. The state cookie only proves the browser
  // started the flow; without this, someone who cannot manage the module could
  // finish it with their own Google account and rebind the site to it.
  if (!(await hasPermission(user, MANAGE_PERMISSION))) return backToSettings(request, 'forbidden')

  const { searchParams } = request.nextUrl
  // The owner pressed Cancel on Google's screen.
  if (searchParams.get('error')) return backToSettings(request, 'cancelled')

  const code = searchParams.get('code')
  const state = searchParams.get('state')
  const storedState = request.cookies.get(OWNER_STATE_COOKIE)?.value
  if (!code || !state || !storedState || state !== storedState) return backToSettings(request, 'expired')

  const siteUrl = getSiteUrlOrNull()
  const client = await getOwnerClient()
  if (!siteUrl || !client) return backToSettings(request, 'failed')

  try {
    const tokens = await exchangeOwnerCode({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      redirectUri: buildOwnerRedirectUri(siteUrl),
      code,
    })
    // access_type=offline with prompt=consent always yields one on a first
    // exchange. Without it the connection would die within the hour, so it is
    // a failure now rather than a mystery tomorrow.
    if (!tokens.refreshToken) return backToSettings(request, 'failed')
    await saveOwnerConnection(tokens.refreshToken, await fetchOwnerEmail(tokens.accessToken))
  } catch (error) {
    // The message only: never anything that might carry a token or the secret.
    console.error('[google-reviews] Google sign-in failed:', error instanceof BusinessProfileError ? error.message : 'unexpected error')
    return backToSettings(request, 'failed')
  }
  return backToSettings(request, 'connected')
}
