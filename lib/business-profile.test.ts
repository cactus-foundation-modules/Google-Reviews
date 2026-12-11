import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  BusinessProfileError,
  buildOwnerAuthUrl,
  buildOwnerRedirectUri,
  describeBusinessProfileError,
  fetchOwnerReviews,
  getOwnerLocation,
  isOwnerLocationName,
  listOwnerLocations,
  originalReviewText,
  refreshOwnerAccessToken,
  toOwnerReview,
} from './business-profile'
import type { OwnerLocation } from './types'

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Answers each fetch with the next body in turn, and records every URL asked for. */
function stubFetchSequence(answers: Array<{ status?: number; body: unknown }>) {
  const urls: string[] = []
  let call = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(url)
    const answer = answers[Math.min(call++, answers.length - 1)]!
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 })
  }))
  return urls
}

const LOCATION: OwnerLocation = {
  name: 'accounts/111/locations/222',
  title: 'The Shop',
  address: 'Leeds',
  placeId: 'ChIJabcdefghij',
  mapsUrl: 'https://maps.google.com/?cid=9',
}

describe('the sign-in links', () => {
  it('builds the redirect address from the site address, with or without a trailing slash', () => {
    expect(buildOwnerRedirectUri('https://example.com/')).toBe('https://example.com/api/m/google-reviews/admin/owner/callback')
    expect(buildOwnerRedirectUri('https://example.com')).toBe('https://example.com/api/m/google-reviews/admin/owner/callback')
  })

  it('asks for offline access with a fresh consent, so a refresh token always comes back', () => {
    const url = new URL(buildOwnerAuthUrl({ clientId: 'cid', redirectUri: 'https://example.com/cb', state: 's1' }))
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('scope')).toContain('https://www.googleapis.com/auth/business.manage')
    expect(url.searchParams.get('state')).toBe('s1')
  })
})

describe('refreshOwnerAccessToken', () => {
  it('explains an expired sign-in in terms of the Testing consent screen, without echoing the body', async () => {
    stubFetchSequence([{ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.', client_secret: 'leak' } }])
    const attempt = refreshOwnerAccessToken({ clientId: 'c', clientSecret: 's', refreshToken: 'r' })
    await expect(attempt).rejects.toBeInstanceOf(BusinessProfileError)
    await expect(attempt).rejects.toThrow(/In production/)
    await expect(attempt).rejects.not.toThrow(/leak/)
  })
})

describe('originalReviewText', () => {
  it('keeps what the reviewer wrote and drops Google\'s translation, either way round', () => {
    expect(originalReviewText('(Translated by Google) Very good\n\n(Original)\nSehr gut')).toBe('Sehr gut')
    expect(originalReviewText('Sehr gut\n\n(Translated by Google)\nVery good')).toBe('Sehr gut')
    expect(originalReviewText('  Lovely desks  ')).toBe('Lovely desks')
    expect(originalReviewText(undefined)).toBe('')
  })
})

describe('toOwnerReview', () => {
  it('turns star words into numbers and uses when it was first posted', () => {
    const review = toOwnerReview({
      name: 'accounts/111/locations/222/reviews/abc',
      reviewer: { displayName: 'Amy', profilePhotoUrl: 'https://lh3.googleusercontent.com/a/1' },
      starRating: 'FOUR',
      comment: 'Good',
      createTime: '2026-12-05T10:00:00Z',
      updateTime: '2026-12-08T10:00:00Z',
    }, LOCATION.mapsUrl)
    expect(review).toMatchObject({ rating: 4, authorName: 'Amy', text: 'Good', reviewUrl: LOCATION.mapsUrl, authorUrl: null })
    expect(review?.publishedAt?.toISOString()).toBe('2026-12-05T10:00:00.000Z')
  })

  it('hides an anonymous reviewer\'s name and photo, and drops a review with no stars', () => {
    const anonymous = toOwnerReview({
      name: 'accounts/1/locations/2/reviews/x',
      reviewer: { displayName: 'Someone', profilePhotoUrl: 'https://lh3.googleusercontent.com/a/2', isAnonymous: true },
      starRating: 'FIVE',
    }, null)
    expect(anonymous).toMatchObject({ authorName: 'A Google user', authorPhotoUrl: null })
    expect(toOwnerReview({ name: 'accounts/1/locations/2/reviews/y', starRating: 'STAR_RATING_UNSPECIFIED' }, null)).toBeNull()
  })
})

describe('isOwnerLocationName', () => {
  it('accepts a full listing name and nothing that could wander off down another path', () => {
    expect(isOwnerLocationName('accounts/111/locations/222')).toBe(true)
    expect(isOwnerLocationName('locations/222')).toBe(false)
    expect(isOwnerLocationName('accounts/111/locations/222/../../x')).toBe(false)
    expect(isOwnerLocationName(42)).toBe(false)
  })
})

describe('describeBusinessProfileError', () => {
  it('names the API to switch on when it is off', () => {
    const message = describeBusinessProfileError(403, {
      error: { code: 403, status: 'PERMISSION_DENIED', message: 'API has not been used in project 1', details: [{ reason: 'SERVICE_DISABLED' }] },
    }, 'Google My Business API')
    expect(message).toMatch(/Google My Business API is switched off/)
  })

  it('reads a zero quota as Google not having approved the project yet', () => {
    expect(describeBusinessProfileError(429, { error: { code: 429, message: 'Quota exceeded' } }, 'My Business Account Management API'))
      .toMatch(/approves the Business Profile API access request/)
  })
})

describe('listOwnerLocations', () => {
  it('walks every account and gives each listing its full name', async () => {
    const urls = stubFetchSequence([
      { body: { accounts: [{ name: 'accounts/111' }, { name: 'accounts/../evil' }] } },
      { body: { locations: [{ name: 'locations/222', title: 'The Shop', storefrontAddress: { locality: 'Leeds', postalCode: 'LS1 1AA' }, metadata: { placeId: 'ChIJabcdefghij', mapsUri: 'https://maps.google.com/?cid=9' } }] } },
    ])
    const locations = await listOwnerLocations('token')
    expect(locations).toEqual([{ ...LOCATION, address: 'Leeds, LS1 1AA' }])
    // The odd account name never became part of a URL.
    expect(urls.some((url) => url.includes('evil'))).toBe(false)
  })
})

describe('getOwnerLocation', () => {
  it('reads one listing by its location part and refuses a malformed name before calling Google', async () => {
    const urls = stubFetchSequence([{ body: { name: 'locations/222', title: 'Renamed', metadata: { placeId: 'ChIJabcdefghij' } } }])
    const location = await getOwnerLocation('token', 'accounts/111/locations/222')
    expect(location).toMatchObject({ name: 'accounts/111/locations/222', title: 'Renamed', placeId: 'ChIJabcdefghij' })
    expect(urls[0]).toContain('/v1/locations/222?')
    await expect(getOwnerLocation('token', 'nonsense')).rejects.toBeInstanceOf(BusinessProfileError)
  })
})

describe('fetchOwnerReviews', () => {
  it('pages through every review, newest first, and takes the rating from the first page', async () => {
    const urls = stubFetchSequence([
      {
        body: {
          averageRating: 4.86,
          totalReviewCount: 3,
          nextPageToken: 'page2',
          reviews: [
            { name: 'accounts/111/locations/222/reviews/a', starRating: 'FIVE', comment: 'Newest', createTime: '2026-12-10T10:00:00Z' },
            { name: 'accounts/111/locations/222/reviews/b', starRating: 'FOUR', comment: 'Middle', createTime: '2026-11-10T10:00:00Z' },
          ],
        },
      },
      { body: { reviews: [{ name: 'accounts/111/locations/222/reviews/c', starRating: 'FIVE', createTime: '2026-10-10T10:00:00Z' }] } },
    ])
    const place = await fetchOwnerReviews('token', LOCATION)
    expect(place).toMatchObject({ placeId: LOCATION.placeId, name: 'The Shop', rating: 4.9, ratingCount: 3 })
    expect(place.reviews.map((review) => review.text)).toEqual(['Newest', 'Middle', ''])
    expect(urls[0]).toContain('orderBy=updateTime%20desc')
    expect(urls[1]).toContain('pageToken=page2')
  })

  it('refuses a listing Google has not put on Maps, before calling Google', async () => {
    const urls = stubFetchSequence([{ body: {} }])
    await expect(fetchOwnerReviews('token', { ...LOCATION, placeId: null })).rejects.toBeInstanceOf(BusinessProfileError)
    expect(urls).toHaveLength(0)
  })
})
