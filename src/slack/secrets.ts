// Secrets never travel through Slack. A message that looks like a pasted secret is not answered,
// stored or passed to the model: the bot asks the poster to rotate it and sends the secure form.
// "@uigraph billing needs STRIPE_TEST_KEY" gets a one-time link to that form instead.

type Rule = { label: string; pattern: RegExp }

// Known credential shapes. Each needs enough characters after its prefix that a placeholder in
// prose ("sk-…", "ghp_xxx") does not match.
const KNOWN: Rule[] = [
  {
    label: 'a private key',
    // The whole block, up to its END line (or the end of the message).
    pattern:
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/,
  },
  { label: 'an AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    label: 'a Stripe key',
    pattern: /\b(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}/,
  },
  { label: 'an API key', pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/ },
  {
    label: 'a GitHub token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/,
  },
  { label: 'a Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { label: 'a GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { label: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}/ },
  {
    label: 'a JWT',
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  },
  {
    label: 'a password or token',
    pattern:
      /\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY)[A-Z0-9_]*\s*[=:]\s*["']?[^\s"'<>]{12,}/i,
  },
]

// A long run of key-like characters that is not a URL, an id or a hash.
const CANDIDATE = /[A-Za-z0-9+/=_-]{32,}/g

function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  let bits = 0
  for (const n of counts.values()) {
    const p = n / s.length
    bits -= p * Math.log2(p)
  }
  return bits
}

function looksRandom(token: string): boolean {
  // Hex (commit SHAs, hashes) and UUIDs are ids people share all the time.
  if (/^[0-9a-f-]+$/i.test(token)) return false
  // Words joined by separators: slugs, identifiers, file names.
  if (/^[A-Za-z]+(?:[-_][A-Za-z0-9]+)+$/.test(token)) return false
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(token))
  return classes.length === 3 && entropy(token) >= 4.2
}

// Slack wraps links and mentions in <…>; a link is a pointer, not a pasted value.
const LINK = /(<[^>\s]*>|https?:\/\/\S+)/

function withoutLinks(text: string): string {
  return text
    .split(LINK)
    .filter((_, i) => i % 2 === 0)
    .join(' ')
}

export type SecretFinding = { label: string }

// Returns what the message seems to contain, or null. It never returns the matched text.
export function detectSecret(text: string): SecretFinding | null {
  for (const rule of KNOWN) {
    if (rule.pattern.test(text)) return { label: rule.label }
  }
  for (const token of withoutLinks(text).match(CANDIDATE) ?? []) {
    if (looksRandom(token)) return { label: 'what looks like a key or token' }
  }
  return null
}

export const REDACTED = '[secret removed]'

// Replaces anything detectSecret would flag, for older messages the model reads from the thread
// (the paste itself may not have been deletable).
export function redactSecrets(text: string): string {
  let out = text
  for (const rule of KNOWN) {
    out = out.replace(
      new RegExp(rule.pattern.source, `${rule.pattern.flags}g`),
      REDACTED
    )
  }
  // Links are kept as they are, as detectSecret ignores them for the entropy check.
  return out
    .split(LINK)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(CANDIDATE, (token) =>
            looksRandom(token) ? REDACTED : token
          )
    )
    .join('')
}

export type SecretTarget = { service: string; name: string }

// "@uigraph billing needs STRIPE_TEST_KEY", with the mention already in the text.
export function parseSecretRequest(text: string): SecretTarget | null {
  const plain = text
    .replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, ' ')
    .replace(/`/g, '')
    .replace(/\\_/g, '_')
    .trim()
  const match =
    /^(?:@uigraph\s+)?([A-Za-z0-9][A-Za-z0-9._-]{0,127})\s+needs\s+(?:an?\s+|the\s+)?([A-Z][A-Z0-9_]{0,63})\s*[.!?]?$/.exec(
      plain
    )
  return match ? { service: match[1], name: match[2] } : null
}

export type Asker = { orgId: string; userId: string }

export type SecretLinker = (
  teamId: string | undefined,
  slackUserId: string,
  target?: SecretTarget
) => Promise<{ url: string; oneTime: boolean } | undefined>

// Links to the write-only form. With a target and Autopilot configured, Autopilot mints a
// one-time link for the asker's org (15 minutes, single use); otherwise it is the plain page.
export function createSecretLinker(deps: {
  frontendUrl?: string
  autopilotUrl?: string
  autopilotToken?: string
  asker?: (teamId: string, slackUserId: string) => Promise<Asker | undefined>
  fetchImpl?: typeof fetch
  onError?: (message: string, error?: unknown) => void
}): SecretLinker {
  const frontend = deps.frontendUrl?.replace(/\/$/, '')
  const fetchImpl = deps.fetchImpl ?? fetch
  return async (teamId, slackUserId, target) => {
    if (frontend === undefined) return undefined
    const page = { url: `${frontend}/dashboard/autopilot`, oneTime: false }
    if (
      target === undefined ||
      teamId === undefined ||
      !deps.autopilotUrl ||
      !deps.autopilotToken ||
      !deps.asker
    ) {
      return page
    }
    try {
      const asker = await deps.asker(teamId, slackUserId)
      if (asker === undefined) return page
      const response = await fetchImpl(
        `${deps.autopilotUrl.replace(/\/$/, '')}/internal/secrets/links`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Token': deps.autopilotToken,
          },
          body: JSON.stringify({ ...asker, ...target }),
        }
      )
      if (!response.ok) {
        deps.onError?.(`Secret link failed: status ${response.status}`)
        return page
      }
      const { path } = (await response.json()) as { path?: string }
      if (typeof path !== 'string' || !path.startsWith('/')) return page
      return { url: `${frontend}${path}`, oneTime: true }
    } catch (error) {
      deps.onError?.('Secret link failed', error)
      return page
    }
  }
}

export function pastedSecretReply(
  finding: SecretFinding,
  deleted: boolean,
  link: string | undefined
): string {
  const removal = deleted
    ? 'I removed your message.'
    : 'Please delete your message: I could not.'
  const form = link
    ? ` Then set the new value through the secure form: ${link}`
    : ' Then set the new value with `uigraph secrets set <service> <NAME>`.'
  return `That looks like ${finding.label}. I did not read, store or pass it on. ${removal} Treat it as exposed and rotate it now.${form}`
}

export function secretRequestReply(
  target: SecretTarget,
  link: { url: string; oneTime: boolean } | undefined
): string {
  const how = `\`uigraph secrets set ${target.service} ${target.name}\``
  if (link === undefined) {
    return `Set ${target.name} for ${target.service} with ${how}. Please don't paste it here.`
  }
  const lifetime = link.oneTime ? ' The link works once, for 15 minutes.' : ''
  return `Set ${target.name} for ${target.service} here: ${link.url}${lifetime} The value goes straight into the secret store, can't be read back, and an admin approves it before use. Please don't paste it here. You can also use ${how}.`
}
