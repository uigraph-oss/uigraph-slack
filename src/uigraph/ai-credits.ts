const CHECK_MS = 3_000

// Asks uigraph-api whether a Slack user may start an AI request, going by their organization's AI
// credits. The answer is why not, or undefined when they may. Not being able to tell is not a
// reason to refuse, so any failure lets the request through.
export function createCreditCheck(
  apiUrl: string,
  internalToken: string,
  onError: (error: unknown) => void,
  fetchImpl: typeof fetch = fetch
) {
  return async (
    teamId: string,
    slackUserId: string
  ): Promise<string | undefined> => {
    try {
      const response = await fetchImpl(
        `${apiUrl}/internal/v1/slack-app/links/${encodeURIComponent(teamId)}/${encodeURIComponent(slackUserId)}/ai-credits`,
        {
          headers: { 'X-Internal-Token': internalToken },
          signal: AbortSignal.timeout(CHECK_MS),
        }
      )
      // An API from before credits has no such route.
      if (response.status === 404) return undefined
      if (!response.ok) throw new Error(`status ${response.status}`)
      const credits = (await response.json()) as {
        allowed: boolean
        message?: string
      }
      if (credits.allowed !== false) return undefined
      return credits.message || 'There are no AI credits left.'
    } catch (error) {
      onError(error)
      return undefined
    }
  }
}
