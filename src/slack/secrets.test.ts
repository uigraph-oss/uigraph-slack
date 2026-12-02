import { describe, expect, it, vi } from 'vitest'
import {
  createSecretLinker,
  detectSecret,
  parseSecretRequest,
  pastedSecretReply,
  REDACTED,
  redactSecrets,
  secretRequestReply,
} from './secrets'

// Built at run time so this file holds no literal that secret scanners flag.
function r(prefix: string, body: string) {
  return prefix + body
}
const SAMPLES: Record<string, string> = {
  stripe: r('sk_test_', '51HxQ2bL4kZq8vT1mN0pR7sW'),
  anthropic: r('sk-ant-', 'api03-Zx8Kq2Lm9Np4Rt7Vw1Yb3Dc6Fg'),
  openai: r('sk-', 'proj-a8Kq2Lm9Np4Rt7Vw1Yb3Dc6FgHj'),
  github: r('ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'),
  slack: r('xoxb-', '1234567890-0987654321-AbCdEfGhIjKlMnOp'),
  aws: r('AKIA', 'IOSFODNN7EXAMPLE'),
  privateKey: r(
    '-----BEGIN ',
    'RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----'
  ),
  opensshKey: r('-----BEGIN ', 'OPENSSH PRIVATE KEY-----'),
  jwt: r(
    'eyJ',
    'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  ),
  assignment: r('DATABASE_PASSWORD=', 'Tr0ub4dor&3-horse-battery'),
  generic: r('', 'q8Zr3Lp0Xv7Nw2Kt9Ms4Bc6Hd1Fy5Gj8Ua'),
}

const NORMAL = [
  'billing needs STRIPE_TEST_KEY',
  '<@U0123ABCD> what is the status of UIG-278?',
  'Merged in 4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39, can you check?',
  'The task id is 3f9c2b7e-8a41-4d2b-9c6e-1a2b3c4d5e6f',
  'See https://linear.app/acme/issue/ENG-123/fix-login-redirect-after-sso-callback?x=AbC123dEf456GhI789jKl012MnO345',
  '<https://github.com/acme/api/pull/42|acme/api#42> is ready for review',
  'const profile = await fetchUserProfileWithPermissions(userId)',
  'set the STRIPE_TEST_KEY via the form, do not paste sk- keys here',
  'the password: is in the vault',
  'ReactQueryDevtoolsPanelComponentWrapper re-renders too often',
  'use_autopilot_secret_store_for_test_credentials_only please',
  'Run `uigraph secrets set billing STRIPE_TEST_KEY` and paste at the prompt',
]

describe('paste detection', () => {
  for (const [name, sample] of Object.entries(SAMPLES)) {
    it(`flags ${name}`, () => {
      const text = `here you go: ${sample} thanks`
      expect(detectSecret(text)).not.toBeNull()
      expect(redactSecrets(text)).not.toContain(
        sample.split('\n')[0].slice(-12)
      )
      expect(redactSecrets(text)).toContain(REDACTED)
    })
  }

  for (const text of NORMAL) {
    it(`leaves a normal message alone: ${text.slice(0, 40)}`, () => {
      expect(detectSecret(text)).toBeNull()
      expect(redactSecrets(text)).toBe(text)
    })
  }

  it('never puts the secret in what it reports or replies', () => {
    for (const sample of Object.values(SAMPLES)) {
      const finding = detectSecret(sample)
      expect(finding).not.toBeNull()
      const said =
        JSON.stringify(finding) +
        pastedSecretReply(
          finding!,
          false,
          'https://app.example/dashboard/autopilot'
        ) +
        pastedSecretReply(finding!, true, undefined)
      expect(said).not.toContain(sample)
      expect(said).toMatch(/rotate/)
    }
  })
})

describe('secret requests', () => {
  it('parses "<service> needs <NAME>"', () => {
    expect(
      parseSecretRequest('<@U0BOT> billing needs STRIPE_TEST_KEY')
    ).toEqual({
      service: 'billing',
      name: 'STRIPE_TEST_KEY',
    })
    expect(
      parseSecretRequest('@uigraph billing needs the `STRIPE\\_TEST\\_KEY`.')
    ).toEqual({
      service: 'billing',
      name: 'STRIPE_TEST_KEY',
    })
    expect(parseSecretRequest('<@U0BOT> what does billing need?')).toBeNull()
    expect(parseSecretRequest('billing needs stripe_test_key')).toBeNull()
    expect(
      parseSecretRequest('billing needs STRIPE_TEST_KEY and more')
    ).toBeNull()
  })

  it('mints a one-time link through Autopilot for the asker', async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json(
        { path: '/dashboard/autopilot#secret-link=tok123', expiresAt: 'x' },
        { status: 201 }
      )
    )
    const link = createSecretLinker({
      frontendUrl: 'https://app.example/',
      autopilotUrl: 'http://autopilot:8086',
      autopilotToken: 'slack-token',
      asker: async () => ({ orgId: 'org1', userId: 'u1' }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    const got = await link('T1', 'U1', {
      service: 'billing',
      name: 'STRIPE_TEST_KEY',
    })
    expect(got).toEqual({
      url: 'https://app.example/dashboard/autopilot#secret-link=tok123',
      oneTime: true,
    })
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ]
    expect(url).toBe('http://autopilot:8086/internal/secrets/links')
    expect(new Headers(init.headers).get('X-Internal-Token')).toBe(
      'slack-token'
    )
    expect(JSON.parse(String(init.body))).toEqual({
      orgId: 'org1',
      userId: 'u1',
      service: 'billing',
      name: 'STRIPE_TEST_KEY',
    })
    expect(
      secretRequestReply({ service: 'billing', name: 'STRIPE_TEST_KEY' }, got)
    ).toMatch(/works once, for 15 minutes/)
  })

  it('falls back to the plain form when Autopilot is not configured or fails', async () => {
    const plain = {
      url: 'https://app.example/dashboard/autopilot',
      oneTime: false,
    }
    const target = { service: 'billing', name: 'STRIPE_TEST_KEY' }
    expect(
      await createSecretLinker({ frontendUrl: 'https://app.example' })(
        'T1',
        'U1',
        target
      )
    ).toEqual(plain)
    const failing = createSecretLinker({
      frontendUrl: 'https://app.example',
      autopilotUrl: 'http://autopilot:8086',
      autopilotToken: 't',
      asker: async () => ({ orgId: 'o', userId: 'u' }),
      fetchImpl: (async () =>
        new Response('no', { status: 500 })) as unknown as typeof fetch,
    })
    expect(await failing('T1', 'U1', target)).toEqual(plain)
    expect(await createSecretLinker({})('T1', 'U1', target)).toBeUndefined()
  })
})
