import { describe, expect, it, vi } from 'vitest'
import { createCreditCheck } from './ai-credits'

function check(answer: () => Response | Promise<Response>) {
  const fetchImpl = vi.fn(async () => answer())
  const onError = vi.fn()
  const run = createCreditCheck('http://api', 'secret', onError, fetchImpl)
  return { fetchImpl, onError, refusal: () => run('T1', 'U/1') }
}

describe('createCreditCheck', () => {
  it('says why a user with no credits is refused', async () => {
    const { fetchImpl, refusal } = check(() =>
      Response.json({ allowed: false, message: 'Out of credits.' })
    )
    expect(await refusal()).toBe('Out of credits.')
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://api/internal/v1/slack-app/links/T1/U%2F1/ai-credits',
      expect.objectContaining({ headers: { 'X-Internal-Token': 'secret' } })
    )
  })

  it.each([
    ['they have credits', 0, () => Response.json({ allowed: true })],
    ['the API has no credits', 0, () => new Response('', { status: 404 })],
    ['the API is failing', 1, () => new Response('', { status: 500 })],
    ['the answer is not JSON', 1, () => new Response('<html>')],
    ['the API is down', 1, () => Promise.reject(new TypeError('down'))],
  ])('lets the request through when %s', async (_name, errors, answer) => {
    const { refusal, onError } = check(answer)
    expect(await refusal()).toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(errors)
  })
})
