// d=$(sh mods/test-dir.sh) && claude plugin test "$d". Secret redaction for run text the deck draws:
// each shape's value replaced where it stands and the text around it kept, each shape with a text it must leave
// alone, the hidden characters, compatibility forms, escapes and line breaks that must not hide a secret from its
// shape, a run detail's free texts as cleanRunDetail draws them, report.md and questions.md as the deck draws them,
// every input of the suite, and random texts of the same pieces, redacting to a text that redacts to itself, and the
// residuals redaction is known to leave, each pinned as drawn today.
import { describe, expect, test } from 'claude-code/testing'
import type { DownbeatProgressRunDetail as RunDetail } from '../progress/types.ts'
import { KNOWN_RESIDUAL_RULES, REDACTED, redactedLine, redactSecrets } from '../deck/redact.ts'
import { cleanRunDetail } from '../deck/view.tsx'
import { safeText } from '../lib/text.ts'
import { decodeEntities, NAMED_CHARACTER_REFERENCES } from '../progress/report-file.ts'
import {
  backslashes, BRAILLE_PATTERN_BLANK, CRAFTED_CLASSES, drawnRunFile, FENCE, IDEOGRAPHIC_SPACE, LINE_SECRET, NO_BREAK_SPACE, OGHAM_SPACE_MARK, PLAIN_READERS,
} from './kit/crafted.ts'
import {
  GENERATED_KEY_NAMES, GENERATED_KEY_SPELLINGS, generatedLine, RANDOM_TEXT_SECRET_MARKER, randomText, seededRandom, SUITE_GENERATED_LINE_SEED,
} from './kit/redact-fuzz.ts'

type ShapeCase = { shape: string; text: string; redacted: string; untouched: string }

/** An input and the text it redacts to. */
type Redacts = readonly [text: string, redacted: string]

const R = REDACTED

/** How long a test that redacts every generated line or every input of the suite may run. */
const SUITE_WIDE_TIMEOUT_MS = 60_000

/** What each reader drew of each text a test read through readingOf. */
const readingsByReader = new Map<(text: string) => string, Map<string, string>>()

/**
 * `text` as `read` draws it, read once however many tests ask: a reader is pure, so each test of every generated line
 * or every input of the suite sees the reading the first of them made, and a text many inputs redact to is read once.
 */
function readingOf(read: (text: string) => string, text: string): string {
  let readings = readingsByReader.get(read)
  if (readings === undefined) {
    readings = new Map()
    readingsByReader.set(read, readings)
  }
  let reading = readings.get(text)
  if (reading === undefined) {
    reading = read(text)
    readings.set(text, reading)
  }
  return reading
}

/** One text per shape that only that shape redacts, what it redacts to, and a text of the same look it leaves alone. */
const SHAPES: readonly ShapeCase[] = [
  {
    shape: 'a PEM private key block',
    text: 'key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\nKUpRKfFLfRYC9AIKjbJTWit+CqvjWYzvQwECAwEAAQ\n-----END RSA PRIVATE KEY-----\ndone',
    redacted: `key:\n-----BEGIN RSA PRIVATE KEY-----\n${R}\n-----END RSA PRIVATE KEY-----\ndone`,
    untouched: '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ\n-----END CERTIFICATE-----',
  },
  {
    shape: 'an Authorization header',
    text: '> Authorization: Basic dXNlcjpwYXNzd29yZA==\n> Accept: */*',
    redacted: `> Authorization: Basic ${R}\n> Accept: */*`,
    untouched: 'the Authorization header is missing',
  },
  {
    shape: 'a Bearer credential',
    text: 'retrying with Bearer 9f8e7d6c5b4a3f2e1d0c after 401',
    redacted: `retrying with Bearer ${R} after 401`,
    untouched: 'the scheme is Bearer.',
  },
  {
    shape: 'an ApiKey credential',
    text: 'sent ApiKey 9f8e7d6c5b4a3f2e to the cluster',
    redacted: `sent ApiKey ${R} to the cluster`,
    untouched: 'apikeys rotate weekly',
  },
  {
    shape: 'a URL\'s userinfo',
    text: 'cloning https://deploy:Zq7v9xPw@git.example.com/org/repo.git',
    redacted: `cloning https://deploy:${R}@git.example.com/org/repo.git`,
    untouched: 'see https://git.example.com/org/repo.git or mail ops@example.com',
  },
  {
    shape: 'a credential assignment',
    text: 'DB_PASSWORD=hunter2 npm test',
    redacted: `DB_PASSWORD=${R} npm test`,
    untouched: 'the password field is required',
  },
  {
    shape: 'a credential after a colon',
    text: 'login failed with password: hunter2 for bob',
    redacted: `login failed with password: ${R} for bob`,
    untouched: 'password reset: done',
  },
  {
    shape: 'a credential\'s YAML block scalar',
    text: 'db:\n  password: |\n    hunter2 secret\n  host: localhost',
    redacted: `db:\n  password: |\n    ${R}\n  host: localhost`,
    untouched: 'notes: |\n  the password field is required',
  },
  {
    shape: 'a credential flag',
    text: 'npx vitest run --token abc --reporter dot',
    redacted: `npx vitest run --token ${R} --reporter dot`,
    untouched: 'gh auth login --token-file token.txt',
  },
  {
    shape: 'a user flag\'s password',
    text: 'curl -u bob:hunter2 https://host',
    redacted: `curl -u bob:${R} https://host`,
    untouched: 'curl -u bob https://host',
  },
  {
    shape: 'an Anthropic key',
    text: 'using key sk-ant-api03-Zq7v9xPwQ in tests',
    redacted: `using key sk-ant-${R} in tests`,
    untouched: 'an ask-ant-colony grows',
  },
  {
    shape: 'Stripe live keys',
    text: 'sk_live_51HqZ7v9xPw rk_live_51HqZ7v9xPw tsk_live_51HqZ7v9xPw',
    redacted: `sk_live_${R} rk_live_${R} tsk_live_${R}`,
    untouched: 'sk_test_51HqZ7v9xPw',
  },
  {
    shape: 'a Google API key',
    text: 'maps AIzaSyDq7v9xPwZq7v9xPwZq7v9xPwZq7v9xP loaded',
    redacted: `maps AIza${R} loaded`,
    untouched: 'AIzaShort',
  },
  {
    shape: 'GitHub tokens',
    text: 'ghp_Zq7v9xPwZq7v9xPwZq7v9xPwZq7v9xPw12 gho_Zq7v9xPwZq7v ghu_Zq7v9xPwZq7v ghs_Zq7v9xPwZq7v ghr_Zq7v9xPwZq7v',
    redacted: `ghp_${R} gho_${R} ghu_${R} ghs_${R} ghr_${R}`,
    untouched: 'ghx_Zq7v9xPwZq7v9xPw ghp_short',
  },
  {
    shape: 'a GitHub fine-grained token',
    text: 'push with github_pat_11ABCDEFG0123456789_abcdefghij now',
    redacted: `push with github_pat_${R} now`,
    untouched: 'github_patterns are fine',
  },
  {
    shape: 'Slack tokens',
    text: 'xoxb-1234567890-abcdefghij xoxp-1234567890 xoxa-1234567890 xoxr-1234567890',
    redacted: `xoxb-${R} xoxp-${R} xoxa-${R} xoxr-${R}`,
    untouched: 'xoxz-1234567890 xox-123',
  },
  {
    shape: 'an AWS access key',
    text: 'key AKIAIOSFODNN7EXAMPLE set',
    redacted: `key AKIA${R} set`,
    untouched: 'AKIAIOSFODNN7EXAMPL AKIAIOSFODNN7EXAMPLEX',
  },
  {
    shape: 'a JWT',
    text: 'got eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk back',
    redacted: `got ${R} back`,
    untouched: 'eyJhbGciOi alone',
  },
]

/**
 * The prefixes of each token shape that takes several, and what follows any of them in a token of the shape. Each token
 * is read in a text of its own: a text holding a word of any shape is read for every shape, so in one text a prefix
 * whose word is missing would be redacted because of the others.
 */
const TOKEN_PREFIXES: readonly { prefixes: readonly string[]; rest: string }[] = [
  { prefixes: ['sk_live_', 'rk_live_', 'tsk_live_'], rest: '51HqZ7v9xPw' },
  { prefixes: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'], rest: 'Zq7v9xPwZq7v' },
  { prefixes: ['xoxa-', 'xoxb-', 'xoxp-', 'xoxr-'], rest: '1234567890' },
  { prefixes: ['AKIA', 'ASIA'], rest: 'IOSFODNN7EXAMPLE' },
]

/**
 * Texts holding no secret that a shape's pattern or a credential key's starts to match and never completes, each for a
 * run of one letter. The kit's engine gives up in little time on a pattern that backtracks too far and finds no match,
 * so such a pattern leaves drawn a secret that stands after one of these.
 */
const NEAR_MISSES: ReadonlyArray<readonly [what: string, build: (run: string) => string]> = [
  ['a URL of a long host', run => `https://${run}`],
  ['a URL of a long host and a port', run => `https://${run}:80`],
  ['a long URL scheme', run => `${run}://x`],
  ['two long parts of a JWT', run => `eyJ${run}.${run}`],
  ['an AWS prefix before many capitals', run => `AKIA${run.toUpperCase()}`],
  ['a scheme and a quote before many backslashes', run => `Bearer "${backslashes(run.length)}"`],
  ['a credential word leading a long word', run => `password${run}`],
  ['a credential word leading a long word in a typographic quote left open', run => `“password${run}`],
  ['a credential word ending a long word', run => `${run}password`],
  ['a long flag', run => `--${run}`],
  ['a long flag holding a credential word before a dash', run => `--${run}token-`],
]
/** How long the runs of NEAR_MISSES are: long enough for the engine to give up on a nested repeat, and far longer. */
const NEAR_MISS_RUN_LENGTHS = [32, 4096]

describe('each secret shape', () => {
  for (const { shape, text, redacted, untouched } of SHAPES) {
    test(`redacts ${shape} and keeps the text around it`, () => {
      expect(redactSecrets(text)).toBe(redacted)
    })

    test(`leaves a text that only looks like ${shape} as written`, () => {
      expect(redactSecrets(untouched)).toBe(untouched)
    })
  }

  for (const [what, build] of NEAR_MISSES) {
    test(`is redacted on the line below ${what} and after it on its line`, () => {
      for (const length of NEAR_MISS_RUN_LENGTHS) {
        for (const before of [`${build('a'.repeat(length))}\n`, `${build('a'.repeat(length))} `]) {
          for (const { shape, text, redacted } of SHAPES) expect(redactSecrets(`${before}${text}`), `${shape}, a run of ${length}`).toBe(`${before}${redacted}`)
        }
      }
    })
  }

  test('redacts a token of each prefix where the text holds no other secret', () => {
    expectEachRedacts(TOKEN_PREFIXES.flatMap(({ prefixes, rest }) => prefixes.map((prefix): Redacts => [`push with ${prefix}${rest} now`, `push with ${prefix}${R} now`])))
  })
})

/** Expects each text to redact to its pair, with the input's JSON as the message. */
function expectEachRedacts(cases: readonly Redacts[], redact: (text: string) => string = redactSecrets): void {
  for (const [text, redacted] of cases) expect(redact(text), JSON.stringify(text)).toBe(redacted)
}

/** Expects each text to come back exactly as given. */
function expectEachDrawnAsWritten(texts: readonly string[]): void {
  for (const text of texts) expect(redactSecrets(text), JSON.stringify(text)).toBe(text)
}

/** A check log holding a key, a bearer token, a PEM block, URL userinfo and a password among ordinary lines. */
const LEAKY_LOG = [
  'command: ANTHROPIC_API_KEY=sk-ant-abc123 npm test',
  'cwd: /repo',
  'Authorization: Bearer eyJhbGciOi…',
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
  '-----END PRIVATE KEY-----',
  'fetching https://user:pw@host/x',
  'password: hunter2',
  'error: Check exited with 1',
].join('\n')

const LEAKED_VALUES = ['sk-ant-abc123', 'abc123', 'eyJhbGciOi', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', ':pw@', 'hunter2']

const CUT_OFF_PRIVATE_KEY: Redacts = ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU', `-----BEGIN OPENSSH PRIVATE KEY-----\n${R}`]

const QUOTED_VALUES: readonly Redacts[] = [
  ['{"password":"hunter 2","user":"bob"}', `{"password":"${R}","user":"bob"}`],
  [String.raw`{\"token\":\"abc\"}`, String.raw`{\"token\":\"${R}\"}`],
  ['secret = \'it is\'', `secret = '${R}'`],
  ['password := "x"', `password := "${R}"`],
]

const BACKTICK_AND_TWICE_ESCAPED_VALUES: readonly Redacts[] = [
  ['password: `hunter2`', `password: \`${R}\``],
  [String.raw`{\\"password\\": \\"hunter2\\"}`, String.raw`{\\"password\\": \\"${R}\\"}`],
]

const TOKEN_USERINFO: Redacts = ['https://Zq7v9xPwZq7v@host/x', `https://${R}@host/x`]

describe('a check log', () => {
  test('draws none of the secret values of a key, a bearer token, a PEM block, URL userinfo and a password, and keeps every other line', () => {
    const redacted = redactSecrets(LEAKY_LOG)
    for (const value of LEAKED_VALUES) expect(redacted, value).not.toContain(value)
    expect(redacted.split('\n')).toEqual([
      `command: ANTHROPIC_API_KEY=${R} npm test`,
      'cwd: /repo',
      `Authorization: Bearer ${R}`,
      '-----BEGIN PRIVATE KEY-----',
      R,
      '-----END PRIVATE KEY-----',
      `fetching https://user:${R}@host/x`,
      `password: ${R}`,
      'error: Check exited with 1',
    ])
  })

  test('redacts a private key whose END line is cut off, to the end of the text', () => {
    expectEachRedacts([CUT_OFF_PRIVATE_KEY])
  })

  test('redacts a quoted value whole, its quotes kept, and a value JSON escapes', () => {
    expectEachRedacts(QUOTED_VALUES)
  })

  test('redacts a backtick-quoted value and a value JSON escapes twice, their quotes kept', () => {
    expectEachRedacts(BACKTICK_AND_TWICE_ESCAPED_VALUES)
  })

  test('redacts a URL\'s userinfo that is a token alone', () => {
    expectEachRedacts([TOKEN_USERINFO])
  })
})

type MarkStartCase = { text: string; head: string; redacted: string }

/** Credentials that start with `!` or `&`, as generated passwords often do, with more text after them on their line. */
const CREDENTIALS_STARTING_WITH_A_MARK: readonly MarkStartCase[] = [
  { text: 'DB_PASSWORD=!Qx7#a npm test', head: 'DB_PASSWORD=', redacted: `DB_PASSWORD=${R} npm test` },
  { text: 'mysql --password=!Qx7#a -h db', head: '--password=', redacted: `mysql --password=${R} -h db` },
  { text: 'export DB_PASSWORD=!Qx7#a && npm test', head: 'DB_PASSWORD=', redacted: `export DB_PASSWORD=${R} && npm test` },
  { text: 'login failed with password: !Qx7#a for user bob', head: 'password:', redacted: `login failed with password: ${R} ${R} user bob` },
  { text: 'PASSWORD=&Zq7v9 next', head: 'PASSWORD=', redacted: `PASSWORD=${R} next` },
  { text: 'echo PASSWORD=!Qx7#a |', head: 'PASSWORD=', redacted: `echo PASSWORD=${R} |` },
  { text: '| db | password: !Qx7#a |', head: 'password:', redacted: `| db | password: ${R} |` },
  { text: 'db:\n  password: &Zq7v9 |\n  host: localhost', head: 'password:', redacted: `db:\n  password: ${R} |\n  host: localhost` },
]

/** Values behind what YAML writes as a tag or an anchor, either of which may instead be the credential itself. */
const CREDENTIALS_BEHIND_A_TAG_OR_ANCHOR: readonly MarkStartCase[] = [
  { text: 'password: !!str hunter2', head: 'password:', redacted: `password: ${R} ${R}` },
  { text: 'password: &pw hunter2', head: 'password:', redacted: `password: ${R} ${R}` },
  { text: 'password: &pw !!str "hunter2"', head: 'password:', redacted: `password: ${R} ${R} "${R}"` },
]

describe('a credential that starts with `!` or `&`', () => {
  test('draws none of the credential and keeps its key and separator, never taking it for a YAML tag or anchor', () => {
    for (const { text, head, redacted } of CREDENTIALS_STARTING_WITH_A_MARK) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      for (const secret of ['Qx7#a', 'Zq7v9']) expect(result, message).not.toContain(secret)
      expect(result, message).toContain(head)
      expect(result, message).toBe(redacted)
    }
  })

  test('redacts a word taken for a YAML tag or anchor together with the value after it, since either may be the credential', () => {
    for (const { text, head, redacted } of CREDENTIALS_BEHIND_A_TAG_OR_ANCHOR) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      expect(result, message).not.toContain('hunter2')
      expect(result, message).toContain(head)
      expect(result, message).toBe(redacted)
    }
  })

  test('redacts its own output to the same text', () => {
    for (const { redacted } of [...CREDENTIALS_STARTING_WITH_A_MARK, ...CREDENTIALS_BEHIND_A_TAG_OR_ANCHOR]) expect(redactSecrets(redacted), JSON.stringify(redacted)).toBe(redacted)
  })
})

type SecondCredentialCase = { text: string; firstKey: string; secondKey: string }

/** A value that starts like a YAML tag or anchor, then a second credential key with its own value on the same line. */
const MARKED_VALUES_BEFORE_A_SECOND_CREDENTIAL: readonly SecondCredentialCase[] = [
  { text: 'password: !Qx7#a token: hunter2', firstKey: 'password:', secondKey: 'token:' },
  { text: '{password: !Qx7#a, token: hunter2}', firstKey: '{password:', secondKey: 'token:' },
  { text: 'password: &pw token: hunter2', firstKey: 'password:', secondKey: 'token:' },
  { text: 'token: !a !b password: hunter2', firstKey: 'token:', secondKey: 'password:' },
  { text: 'password: !Qx7#a token = hunter2', firstKey: 'password:', secondKey: 'token =' },
  { text: 'retrying with password: !Qx7#a api_key: AbCdEf123 host db', firstKey: 'password:', secondKey: 'api_key:' },
  { text: 'password: !Qx7#a "token": hunter2', firstKey: 'password:', secondKey: '"token":' },
  { text: 'password: !Qx7#a DB_PASSWORD: hunter2', firstKey: 'password:', secondKey: 'DB_PASSWORD:' },
  { text: 'password: &Zq7v9 refresh_token: hunter2', firstKey: 'password:', secondKey: 'refresh_token:' },
]

const SECOND_CREDENTIAL_SECRETS = ['hunter2', 'AbCdEf123', 'Qx7#a', 'Zq7v9', '&pw']

const MARKED_VALUES_DRAWN: readonly Redacts[] = [
  ['password: !Qx7#a token: hunter2', `password: ${R} token: ${R}`],
  ['token: !a !b password: hunter2', `token: ${R} ${R} password: ${R}`],
  ['password: !Qx7#a token = hunter2', `password: ${R} token = ${R}`],
  ['retrying with password: !Qx7#a api_key: AbCdEf123 host db', `retrying with password: ${R} api_key: ${R} host db`],
]

const TAGS_AND_ANCHORS_BEFORE_NO_KEY: readonly Redacts[] = [
  ['password: !!str hunter2', `password: ${R} ${R}`],
  ['password: &pw hunter2', `password: ${R} ${R}`],
  ['password: &pw |\n  token: hunter2', `password: &pw |\n  ${R}`],
]

describe('a value that looks like a YAML tag or anchor before a second credential key', () => {
  for (const [name, redact] of [['redactSecrets', redactSecrets], ['redactedLine', redactedLine]] as const) {
    test(`${name} redacts both values and keeps both keys as written`, () => {
      for (const { text, firstKey, secondKey } of MARKED_VALUES_BEFORE_A_SECOND_CREDENTIAL) {
        const message = JSON.stringify(text)
        const result = redact(text)
        for (const secret of SECOND_CREDENTIAL_SECRETS) expect(result, message).not.toContain(secret)
        expect(result, message).toContain(`${firstKey} ${R}`)
        expect(result, message).toContain(`${secondKey} ${R}`)
      }
    })
  }

  test('redacts each value where it stood and keeps the text after it', () => {
    expectEachRedacts(MARKED_VALUES_DRAWN)
  })

  test('still reads a tag or an anchor before a value that is no key, and before a block scalar', () => {
    expectEachRedacts(TAGS_AND_ANCHORS_BEFORE_NO_KEY)
  })

  test('redacts its own output to the same text', () => {
    for (const { text } of MARKED_VALUES_BEFORE_A_SECOND_CREDENTIAL) {
      const once = redactSecrets(text)
      expect(redactSecrets(once), JSON.stringify(text)).toBe(once)
    }
  })
})

type OpenedKeyCase = { text: string; innerKey: string }

/** A value, most often one YAML reads as a tag or an anchor, then a credential key a bracket, sigil or quote opens. */
const VALUES_BEFORE_AN_OPENED_KEY: readonly OpenedKeyCase[] = [
  { text: 'secrets: &defaults {token: hunter2}', innerKey: '{token:' },
  { text: 'password: !!map {token: hunter2}', innerKey: '{token:' },
  { text: 'secret: !vault {api_key: AbCdEf123, user: bob}', innerKey: '{api_key:' },
  { text: 'secrets: &d {token: "hunter2"}', innerKey: '{token:' },
  { text: 'db:\n  secrets: &creds {password: hunter2, user: app}', innerKey: '{password:' },
  { text: 'password: !Qx7#a (token: hunter2)', innerKey: '(token:' },
  { text: 'auth failed (password: !Qx7#a) (token: hunter2)', innerKey: '(token:' },
  { text: 'password: &pw {token: hunter2}', innerKey: '{token:' },
  { text: '{password: !Qx7#a, {token: hunter2}}', innerKey: '{token:' },
  { text: 'password: !Qx7#a [token: hunter2]', innerKey: '[token:' },
  { text: 'password: !Qx7#a <token: hunter2>', innerKey: '<token:' },
  { text: 'password: !Qx7#a (token = hunter2)', innerKey: '(token =' },
  { text: 'password: !Qx7#a (token=\'hunter2\')', innerKey: '(token=' },
  { text: 'password: !Qx7#a $token = hunter2', innerKey: '$token =' },
  { text: 'password: !Qx7#a @token: hunter2', innerKey: '@token:' },
  { text: 'password: !Qx7#a *token: hunter2', innerKey: '*token:' },
  { text: 'password: !Qx7#a +token: hunter2', innerKey: '+token:' },
  { text: 'password: !Qx7#a #token: hunter2', innerKey: '#token:' },
  { text: 'password: !Qx7#a /token: hunter2', innerKey: '/token:' },
  { text: 'password: !Qx7#a ~token: hunter2', innerKey: '~token:' },
  { text: 'password: !Qx7#a |token: hunter2', innerKey: '|token:' },
  { text: 'token: !a !b (password: hunter2)', innerKey: '(password:' },
]

const OPENED_KEY_SECRETS = ['hunter2', 'AbCdEf123', 'Qx7#a']

/** Each bare value runs to the next blank, so a bracket or comma closing it goes with it; a quoted value keeps its closing. */
const VALUES_BEFORE_AN_OPENED_KEY_DRAWN: readonly Redacts[] = [
  ['secrets: &defaults {token: hunter2}', `secrets: ${R} {token: ${R}`],
  ['secret: !vault {api_key: AbCdEf123, user: bob}', `secret: ${R} {api_key: ${R} user: bob}`],
  ['auth failed (password: !Qx7#a) (token: hunter2)', `auth failed (password: ${R} (token: ${R}`],
  ['{password: !Qx7#a, {token: hunter2}}', `{password: ${R} {token: ${R}`],
  ['password: !Qx7#a (token=\'hunter2\')', `password: ${R} (token='${R}')`],
  ['token: !a !b (password: hunter2)', `token: ${R} ${R} (password: ${R}`],
]

/** Values holding a blank, drawn blank or inside a quote left open, then a key a bracket or `|` opens with no blank before it. */
const VALUES_HOLDING_A_BLANK_BEFORE_AN_OPENED_KEY = [
  `password: abc${NO_BREAK_SPACE}def(token=xyz)`,
  `password: abc${IDEOGRAPHIC_SPACE}def{token: xyz}`,
  `DB_PASSWORD=abc${BRAILLE_PATTERN_BLANK}def)api_key=xyz`,
  `password: abc${NO_BREAK_SPACE}def|token: xyz`,
  'password: "abc def(token=xyz)',
  '"password": "Bearer abc|token: xyz"',
  `curl -u bob:abc${NO_BREAK_SPACE}def(token=xyz) https://host`,
]

describe('a value before a credential key that a bracket, sigil or quote opens', () => {
  for (const [name, redact] of [['redactSecrets', redactSecrets], ['redactedLine', redactedLine]] as const) {
    test(`${name} redacts both values and keeps the inner key with its opening character and separator`, () => {
      for (const { text, innerKey } of VALUES_BEFORE_AN_OPENED_KEY) {
        const message = JSON.stringify(text)
        const result = redact(text)
        for (const secret of OPENED_KEY_SECRETS) expect(result, message).not.toContain(secret)
        expect(result, message).toContain(innerKey)
      }
    })
  }

  test('redacts each value where it stood, a bare one to the next blank, and keeps the opening brackets and the text around it', () => {
    expectEachRedacts(VALUES_BEFORE_AN_OPENED_KEY_DRAWN)
  })

  test('redacts its own output to the same text', () => {
    for (const { text } of VALUES_BEFORE_AN_OPENED_KEY) {
      const once = redactSecrets(text)
      expect(redactSecrets(once), JSON.stringify(text)).toBe(once)
    }
  })

  test('draws neither value, redacted once or twice, when the first holds a blank its mark replaces', () => {
    for (const text of VALUES_HOLDING_A_BLANK_BEFORE_AN_OPENED_KEY) {
      const once = redactSecrets(text)
      const twice = redactSecrets(once)
      for (const secret of ['abc', 'def', 'xyz']) {
        expect(once, JSON.stringify(text)).not.toContain(secret)
        expect(twice, JSON.stringify(text)).not.toContain(secret)
      }
      expect(twice, JSON.stringify(text)).toBe(once)
    }
  })
})

type KeyAfterAQuoteCase = { text: string; secondKey: string }

/** A quoted value, then a credential key that a bracket, sigil, quote or nothing sets apart from the closing quote. */
const KEYS_AFTER_A_CLOSING_QUOTE: readonly KeyAfterAQuoteCase[] = [
  { text: '{"password":"hunter1"}{"token":"hunter2"}', secondKey: '"token"' },
  { text: 'password: "hunter1"token: hunter2', secondKey: 'token' },
  { text: 'data: {"user":"bob","password":"hunter1"}{"api_key":"AbCdEf123"}', secondKey: '"api_key"' },
  { text: '(password=\'hunter1\')(token=\'hunter2\')', secondKey: 'token' },
  { text: '[password="hunter1"][token="hunter2"]', secondKey: 'token' },
  { text: 'password=\'hunter1\'>token=\'hunter2\'', secondKey: 'token' },
  { text: 'password:"hunter1"}token:"hunter2"', secondKey: 'token' },
  { text: '|password: "hunter1"|token: "hunter2"|', secondKey: 'token' },
  { text: '\'secret\'=\'hunter1\'|DB_PASSWORD = hunter2', secondKey: 'DB_PASSWORD' },
  { text: 'password=`hunter1`+token=hunter2', secondKey: 'token' },
  { text: 'password: "hunter1"#token: hunter2', secondKey: 'token' },
]

const KEY_AFTER_A_CLOSING_QUOTE_SECRETS = ['hunter1', 'hunter2', 'AbCdEf123']

describe('a credential key right after a quoted value', () => {
  test('ends that value at its closing quote and keeps its own value redacted, in redactSecrets and redactedLine', () => {
    for (const redact of [redactSecrets, redactedLine]) {
      for (const { text, secondKey } of KEYS_AFTER_A_CLOSING_QUOTE) {
        const message = JSON.stringify(text)
        const result = redact(text)
        for (const secret of KEY_AFTER_A_CLOSING_QUOTE_SECRETS) expect(result, message).not.toContain(secret)
        expect(result, message).toContain(secondKey)
      }
    }
  })
})

/** Quoted first values holding no ASCII letter or digit, in every quote kind. */
const QUOTED_VALUES_OF_NO_ASCII_WORD_CHARACTER = ['"пароль"', '\'пароль\'', '`пароль`', '"!@#"', '\'!@#\'', '`!@#`']
/** First values a quote closes, which a key may follow with no gap. */
const QUOTED_FIRST_VALUES = new Set(['"hunter1"', '\'hunter1\'', '`hunter1`', ...QUOTED_VALUES_OF_NO_ASCII_WORD_CHARACTER])
/** First values: plain, quoted, behind a tag or an anchor, and a word that only looks like one. */
const FIRST_VALUES = ['hunter1', '!Qx7#a', '&Qx7#a', '!Qx7#a hunter1', '&Qx7#a hunter1', '!!Qx7#a hunter1', '&Qx7#a !Qx7#a hunter1', ...QUOTED_FIRST_VALUES]
const FIRST_KEYS = ['password: ', '"password": ', 'PASSWORD:\t']
/** What may stand before a key: nothing, an opening bracket or sigil, or a quote, which then also closes the key. */
const KEY_OPENINGS = ['', '{', '(', '[', '<', '$', '@', '*', '+', '#', '/', '~', '|', '"', '\'', '`', '\\"']
const QUOTE_OPENINGS = new Set(['"', '\'', '`', '\\"'])
const KEY_SEPARATORS = [': ', ':', ' : ', ':\t', '=', ' = ', ':=', '=>', '==', '%3A', '%3D']
const VALUE_GAPS = [' ', '   ', '\t', ',', ', ', ';', '; ', ' ,\t']
const SECOND_VALUES = ['hunter2', '"hunter2"']

/** The gaps that may stand after a first value: any of VALUE_GAPS, or none after a closing quote. */
const gapsAfter = (firstValue: string): readonly string[] => QUOTED_FIRST_VALUES.has(firstValue) ? ['', ...VALUE_GAPS] : VALUE_GAPS

/**
 * Whether a second key after `gap` stands inside the first value's last word: no blank and no closing quote sets it
 * apart, so it may be redacted with that value.
 */
const isInsideFirstValue = (firstValue: string, gap: string): boolean => !QUOTED_FIRST_VALUES.has(firstValue) && !/[ \t]/.test(gap)

type TwoCredentialLine = { text: string; firstKey: string; secondKey: string; isSecondKeyInsideFirstValue: boolean }

/** Every pairing of a first value with a second key: its opening, its separator and the gap before it. */
function* twoCredentialLines(): Generator<TwoCredentialLine> {
  for (const firstKey of FIRST_KEYS) {
    for (const firstValue of FIRST_VALUES) {
      for (const opening of KEY_OPENINGS) {
        const closing = QUOTE_OPENINGS.has(opening) ? opening : ''
        for (const separator of KEY_SEPARATORS) {
          for (const gap of gapsAfter(firstValue)) {
            for (const secondValue of SECOND_VALUES) {
              const secondKey = `${opening}token${closing}${separator}`
              yield {
                text: `${firstKey}${firstValue}${gap}${secondKey}${secondValue}`,
                firstKey: firstKey.trimEnd(),
                secondKey,
                isSecondKeyInsideFirstValue: isInsideFirstValue(firstValue, gap),
              }
            }
          }
        }
      }
    }
  }
}

const GENERATED_SECRETS = ['hunter1', 'hunter2', 'Qx7#a', 'пароль', '!@#']

describe('two credentials on one line, generated', () => {
  for (const [name, redact, asDrawn] of [
    ['redactSecrets', redactSecrets, (text: string) => text],
    ['redactedLine', redactedLine, (text: string) => text.replace(/\t+/g, ' ')],
  ] as const) {
    test(`${name} draws neither value and the first key, and the second key unless it stands inside the first value, for every first value, opening, separator and gap`, { timeoutMs: SUITE_WIDE_TIMEOUT_MS }, () => {
      const drawnWrongly: string[] = []
      let count = 0
      for (const { text, firstKey, secondKey, isSecondKeyInsideFirstValue } of twoCredentialLines()) {
        const result = readingOf(redact, text)
        const isSecondKeyDrawnRightly = isSecondKeyInsideFirstValue || result.includes(asDrawn(secondKey))
        const isDrawnRightly = GENERATED_SECRETS.every(secret => !result.includes(secret)) && result.includes(asDrawn(firstKey)) && isSecondKeyDrawnRightly
        if (!isDrawnRightly) drawnWrongly.push(`${JSON.stringify(text)} -> ${JSON.stringify(result)}`)
        count += 1
      }
      expect(drawnWrongly.slice(0, 20), `${drawnWrongly.length} of ${count} drawn wrongly`).toEqual([])
      const gapCount = FIRST_VALUES.reduce((total, firstValue) => total + gapsAfter(firstValue).length, 0)
      expect(count).toBe(FIRST_KEYS.length * gapCount * KEY_OPENINGS.length * KEY_SEPARATORS.length * SECOND_VALUES.length)
    })
  }
})

/** Bare values holding characters that end a word in code, each redacted whole up to the next space or tab. */
const BARE_VALUES_TO_THE_NEXT_BLANK: readonly Redacts[] = [
  ['DB_PASSWORD=Xk9>mQ2}vL npm test', `DB_PASSWORD=${R} npm test`],
  ['password: p@ss)w0rd!', `password: ${R}`],
  ['export API_KEY=a1]b2)c3>d4}e5', `export API_KEY=${R}`],
  ['password: abc,def;ghi next', `password: ${R} next`],
  ['{password: x}', `{password: ${R}`],
  ['cfg={password=x}', `cfg={password=${R}`],
  ['password: x}y', `password: ${R}`],
]

/** Bare values holding a character a terminal draws blank, which does not end them as a space or a tab does. */
const BARE_VALUES_HOLDING_A_DRAWN_BLANK: readonly Redacts[] = [
  [`password: abc${NO_BREAK_SPACE}def next`, `password: ${R} next`],
  [`token=abc${IDEOGRAPHIC_SPACE}def next`, `token=${R} next`],
  [`password: abc${BRAILLE_PATTERN_BLANK}def next`, `password: ${R} next`],
  [`DB_PASSWORD=abc${OGHAM_SPACE_MARK}def npm test`, `DB_PASSWORD=${R} npm test`],
]

/** A word inside a bare value that reads as a key: part of that value, and a key whose own value, the word after it, is redacted too. */
const KEY_LOOKING_WORDS_INSIDE_A_VALUE: readonly Redacts[] = [
  ['password: abc+xyzpwd= next', `password: ${R} ${R}`],
  ['password: Xk9!@#$token=abc', `password: ${R}`],
  ['password: abc+token: next', `password: ${R} ${R}`],
  ['DB_PASSWORD=x!token= npm test', `DB_PASSWORD=${R} ${R} test`],
]

/** A key after a space or a tab, which ends the value before it, so the key is drawn and keeps its own value redacted. */
const KEYS_ENDING_A_VALUE: readonly Redacts[] = [
  ['{password: !Qx7#a, token: hunter2}', `{password: ${R} token: ${R}`],
  ['password: hunter1 token: hunter2', `password: ${R} token: ${R}`],
  ['password: hunter1\ttoken: hunter2', `password: ${R}\ttoken: ${R}`],
  ['password: x, token=hunter2', `password: ${R} token=${R}`],
]

/** Keys that a `,`, `;`, `&` or a drawn blank sets apart, or that lead the value, inside the bare value of the key before them. */
const KEYS_INSIDE_A_VALUE: readonly Redacts[] = [
  ['password: hunter1,token: hunter2', `password: ${R} ${R}`],
  ['token=abc;password=def', `token=${R}`],
  ['curl https://api.example.com/x?api_key=AbCdEf123&token=hunter2', `curl https://api.example.com/x?api_key=${R}`],
  [`password: hunter1${NO_BREAK_SPACE}token: hunter2`, `password: ${R} ${R}`],
  [`password: hunter1${BRAILLE_PATTERN_BLANK}token: hunter2`, `password: ${R} ${R}`],
  ['password= token=hunter2', `password= ${R}`],
  ['password: abcPwD12==,token: hunter2', `password: ${R} ${R}`],
  ['password: abcPwD12==&token=hunter2', `password: ${R}`],
]

/** Words leading a value that read as a key but end as base64 padding does, each key's own value, the word after it, redacted too. */
const PADDED_WORDS_LEADING_A_VALUE: readonly Redacts[] = [
  ['password: mysecret== failed', `password: ${R} ${R}`],
  ['password: abc-xyzpwd= next', `password: ${R} ${R}`],
  ['DB_PASSWORD=my-token= npm test', `DB_PASSWORD=${R} ${R} test`],
  ['login with password: mysecret== failed for bob', `login with password: ${R} ${R} for bob`],
  ['{password: mysecret==}', `{password: ${R}`],
  ['npx run --token abcPwDdef== next', `npx run --token ${R} ${R}`],
  [`password: mysecret==${NO_BREAK_SPACE}x next`, `password: ${R} next`],
  ['password: mysecret== token: hunter2', `password: ${R} ${R} ${R}`],
  ['password: mysecret== token=x', `password: ${R} ${R}`],
]

/** Tokens holding a credential word that end in base64 padding, raw or URL-escaped, before more text with no blank. */
const PADDED_TOKENS_BEFORE_MORE_TEXT: readonly Redacts[] = [
  ['https://h/x?token=abcPwD12==&a=1', `https://h/x?token=${R}`],
  ['curl -H x -d token=abcPwD12==&grant=y', `curl -H x -d token=${R}`],
  ['password: abcPwD12==;x', `password: ${R}`],
  ['token=abcpwd%3D%3D next', `token=${R} next`],
  ['https://h/x?token=abcPwD12%3D%3D&a=1', `https://h/x?token=${R}`],
]

const PADDED_TOKEN_BEFORE_A_KEY_WITH_NO_CREDENTIAL = 'password: abcPwD12==,user: bob'

/** Keys leading the value of the key before them: part of that value, and their own values redacted too. */
const KEYS_LEADING_A_VALUE: readonly Redacts[] = [
  ['password: token: x', `password: ${R} ${R}`],
  ['secrets: {token: hunter2}', `secrets: ${R} ${R}`],
]

describe('a bare credential value', () => {
  test('runs to the next space or tab, a closing bracket, comma or semicolon inside it included', () => {
    expectEachRedacts(BARE_VALUES_TO_THE_NEXT_BLANK)
    expectEachRedacts(BARE_VALUES_TO_THE_NEXT_BLANK, redactedLine)
  })

  test('runs past a character a terminal draws blank, which it draws as a space only outside a value', () => {
    expectEachRedacts(BARE_VALUES_HOLDING_A_DRAWN_BLANK)
  })

  test('holds a word that reads as a key with no blank before it, which redacts its own value too', () => {
    expectEachRedacts(KEY_LOOKING_WORDS_INSIDE_A_VALUE)
  })

  test('ends at a space or a tab, so a key after it is drawn and keeps its own value redacted', () => {
    expectEachRedacts(KEYS_ENDING_A_VALUE)
  })

  test('holds a key that a `,`, `;`, `&` or a drawn blank sets apart, which redacts its own value too', () => {
    expectEachRedacts(KEYS_INSIDE_A_VALUE)
  })

  test('holds a word leading it that reads as a key ending in base64 padding, which redacts its own value too', () => {
    expectEachRedacts(PADDED_WORDS_LEADING_A_VALUE)
  })

  test('holds a token ending in base64 padding whole, a credential word inside it and text after it included', () => {
    expectEachRedacts(PADDED_TOKENS_BEFORE_MORE_TEXT)
    expect(redactSecrets(PADDED_TOKEN_BEFORE_A_KEY_WITH_NO_CREDENTIAL), JSON.stringify(PADDED_TOKEN_BEFORE_A_KEY_WITH_NO_CREDENTIAL)).not.toContain('abcPwD12')
  })

  test('holds a key leading it, which redacts its own value too', () => {
    expectEachRedacts(KEYS_LEADING_A_VALUE)
  })
})

const VALUES_RUNNING_OVER_A_KEY_WITH_NO_VALUE: readonly Redacts[] = [
  ['password: mysecret==', `password: ${R}`],
  ['password: abc+xyzpwd=', `password: ${R}`],
]

describe('a credential key with no value of its own', () => {
  test('is part of the value it ends, so that value is redacted whole', () => {
    expectEachRedacts(VALUES_RUNNING_OVER_A_KEY_WITH_NO_VALUE)
  })
})

/** Values another shape already redacted, a delimiter and a credential key after each. */
const MARKS_BEFORE_A_KEY: readonly Redacts[] = [
  ['ANTHROPIC_API_KEY=sk-ant-abc123;OTHER_TOKEN=xyz', `ANTHROPIC_API_KEY=${R}`],
  ['X=sk-ant-abc123;OTHER_TOKEN=xyz', `X=sk-ant-${R};OTHER_TOKEN=${R}`],
  ['export TOKEN=ghp_Zq7v9xPwZq7v9xPwZq7v9xPw&&PASSWORD=x', `export TOKEN=${R}`],
  ['PASSWORD=sk-ant-abc123&token=hunter2', `PASSWORD=${R}`],
]

describe('a mark another shape left before a credential key', () => {
  test('is drawn as one mark with the value holding it, never running into another mark', () => {
    expectEachRedacts(MARKS_BEFORE_A_KEY)
    for (const [text] of MARKS_BEFORE_A_KEY) expect(redactedLine(text), JSON.stringify(text)).not.toContain('»»')
  })
})

/** A token shape covering a credential key, a header value word ending in one, and a key's value covering a scheme. */
const TOKEN_SHAPES_AND_KEYS_COVERING_EACH_OTHER: readonly Redacts[] = [
  ['Bearer password=hunter2', `Bearer ${R}`],
  ['ApiKey api_key=hunter2 next', `ApiKey ${R} next`],
  ['x sk-ant-abc123password=hunter2', `x sk-ant-${R}=${R}`],
  ['ghp_Zq7v9xPwZq7v9xPwtoken=hunter2', `ghp_${R}=${R}`],
  ['Authorization: x DB_PASSWORD="hunter 2"', `Authorization: x ${R}"${R}"`],
  ['--token Bearer abcdef123456', `--token ${R} ${R}`],
]

describe('a token shape and a credential key that cover each other', () => {
  test('are both redacted, neither hiding the other\'s secret', () => {
    expectEachRedacts(TOKEN_SHAPES_AND_KEYS_COVERING_EACH_OTHER)
    expectEachRedacts(TOKEN_SHAPES_AND_KEYS_COVERING_EACH_OTHER, redactedLine)
  })
})

/** Flags naming a credential, with a blank or `=` before the value, and the password after a user flag's colon. */
const CREDENTIAL_FLAGS: readonly Redacts[] = [
  ['npx vitest run --token abc', `npx vitest run --token ${R}`],
  ['docker login -u bob --password hunter2', `docker login -u bob --password ${R}`],
  ['deploy --api-key AbCdEf123 --region eu', `deploy --api-key ${R} --region eu`],
  ['deploy --apikey AbCdEf123', `deploy --apikey ${R}`],
  ['run --token\tabc', `run --token\t${R}`],
  ['psql --db-password=hunter2 -h db', `psql --db-password=${R} -h db`],
  ['vault login --client-secret "hunter 2" now', `vault login --client-secret "${R}" now`],
  ['mysql --passwd hunter2', `mysql --passwd ${R}`],
  ['curl -u bob:hunter2 https://host', `curl -u bob:${R} https://host`],
  ['curl --user bob:hunter2 https://host', `curl --user bob:${R} https://host`],
  ['curl --user=bob:hunter2 https://host', `curl --user=bob:${R} https://host`],
  ['curl -u bob:pa:ss https://host', `curl -u bob:${R} https://host`],
  ['curl -u \'bob:hunter 2\' https://host', `curl -u 'bob:${R}' https://host`],
]

/** Flags that name no credential, or a file holding one, and a user flag with no password. */
const FLAGS_DRAWN_AS_WRITTEN = [
  'psql --password-file x',
  'gh auth login --token-file x',
  'vitest --reporter dot',
  'serve -p 8080',
  'git add -u',
  'curl -u bob https://host',
  'curl --user-agent a:b https://host',
  'find . -user root',
]

/** Credential flags whose next word is a flag of its own, `-` and a letter or `--` and a name, and so no value. */
const FLAGS_BEFORE_A_FLAG = [
  'mysql --password -u root',
  'mysql --password -p',
  'run --token --verbose',
  'run --token -x',
  'deploy --api-key --region eu',
  'deploy --api-key --region=eu-1 now',
  'run --token\t-x',
]

/** Values starting with a dash that a credential flag takes: a word that reads as no flag, and any word after `=`. */
const DASHED_VALUES_AFTER_A_FLAG: readonly Redacts[] = [
  ['mysql --password -abc123 -h db', `mysql --password ${R} -h db`],
  ['run --token -X1', `run --token ${R}`],
  ['run --token --a:b', `run --token ${R}`],
  ['run --token -', `run --token ${R}`],
  ['run --token --password hunter2', `run --token --password ${R}`],
  ['run --token=--verbose next', `run --token=${R} next`],
]

/** `--no-` flags, which turn a credential off and take no value. */
const NO_FLAGS = ['run --no-token next', 'deploy --no-api-key --region eu', 'run --no-secret x', 'run --NO-TOKEN next']

/** User flags whose value is a URL, its first colon starting `://`, or a path, a `/` before its first colon. */
const URL_AND_PATH_USER_VALUES = [
  'pip install -U https://x/y.whl',
  'pip install -U "https://x/y.whl"',
  'git add -u src/a.ts:12:3',
  'git add -u /abs/a.ts:12',
  'curl --user=https://host/x:y',
  'curl -u \'https://host:8080/x\'',
]

/** User flags whose value is neither a URL nor a path, read as `user:password` whatever the command or the flag's case. */
const USER_VALUES_NEITHER_URL_NOR_PATH: readonly Redacts[] = [
  ['curl -U proxyuser:pw https://host', `curl -U proxyuser:${R} https://host`],
  ['curl -u bob:pw/x https://host', `curl -u bob:${R} https://host`],
  ['curl --USER bob:pw', `curl --USER bob:${R}`],
  ['pip install -U name:1.0', `pip install -U name:${R}`],
]

/** A URL's own userinfo after a user flag, which the URL shape redacts. */
const URL_USERINFO_AFTER_A_USER_FLAG: Redacts = ['pip install -U https://bob:pw@host/y.whl', `pip install -U https://bob:${R}@host/y.whl`]

/** A user flag inside a value that a drawn blank holds, whose own value holds no password and stays drawn. */
const USER_FLAGS_INSIDE_A_VALUE: readonly Redacts[] = [
  [`password: abc${NO_BREAK_SPACE}-u bob next`, `password: ${R} bob next`],
  [`x secret%3Dbob:hunter1${NO_BREAK_SPACE}'-u bobpwd=)`, `x secret%3D${R} bobpwd=${R}`],
]

/** User flags whose value starts with a credential key ending in `=`, then a colon and a password of no ASCII word character. */
const USER_FLAGS_LED_BY_A_KEY: readonly Redacts[] = [
  ['curl -u pwd=:!@# https://host', `curl -u pwd=${R} https://host`],
  ['curl --user api_key=:%^& https://host', `curl --user api_key=${R} https://host`],
  ['curl -u bob_token=:#$% https://host', `curl -u bob_token=${R} https://host`],
  ['-u ?api_key=}#:==', `-u ?api_key=${R}`],
  ['--user --password=&:= ”', `--user --password=${R} ”`],
]

/** Texts whose values hold `!@#`, `%^&`, `#$%` or `$$` and nothing else a second redaction could read differently. */
const VALUES_OF_NO_ASCII_WORD_CHARACTER = [...USER_FLAGS_LED_BY_A_KEY.slice(0, 3).map(([text]) => text), 'password: "!@#"(token=$$) next']

const PUNCTUATION_SECRETS = ['!@#', '%^&', '#$%', '$$']

describe('a credential flag on a command line', () => {
  test('keeps the flag and redacts its value after a blank or `=`, and only the password of a user flag', () => {
    expectEachRedacts(CREDENTIAL_FLAGS)
    expectEachRedacts(CREDENTIAL_FLAGS.map(([text, redacted]) => [text, redacted.replace(/\t/g, ' ')]), redactedLine)
  })

  test('leaves a flag naming no credential, or a file holding one, as written', () => {
    expectEachDrawnAsWritten(FLAGS_DRAWN_AS_WRITTEN)
  })

  test('takes no flag after a credential flag for its value, in redactSecrets and redactedLine', () => {
    expectEachDrawnAsWritten(FLAGS_BEFORE_A_FLAG)
    for (const text of FLAGS_BEFORE_A_FLAG) expect(redactedLine(text), JSON.stringify(text)).toBe(text.replace(/\t/g, ' '))
  })

  test('redacts a value starting with a dash that reads as no flag', () => {
    expectEachRedacts(DASHED_VALUES_AFTER_A_FLAG)
    expectEachRedacts(DASHED_VALUES_AFTER_A_FLAG, redactedLine)
  })

  test('takes a `--no-` flag for no credential flag', () => {
    expectEachDrawnAsWritten(NO_FLAGS)
  })

  test('leaves a user value that is a URL or a path as written', () => {
    expectEachDrawnAsWritten(URL_AND_PATH_USER_VALUES)
    for (const text of URL_AND_PATH_USER_VALUES) expect(redactedLine(text), JSON.stringify(text)).toBe(text)
  })

  test('redacts the password of a user value that is neither a URL nor a path, whatever the flag\'s case', () => {
    expectEachRedacts(USER_VALUES_NEITHER_URL_NOR_PATH)
    expectEachRedacts(USER_VALUES_NEITHER_URL_NOR_PATH, redactedLine)
  })

  test('still redacts the userinfo of a URL after a user flag', () => {
    expectEachRedacts([URL_USERINFO_AFTER_A_USER_FLAG])
  })

  test('is part of a value that a drawn blank holds, its own value holding no password drawn', () => {
    expectEachRedacts(USER_FLAGS_INSIDE_A_VALUE)
  })

  test('redacts a user value led by a credential key from that key\'s separator, the same text when redacted again', () => {
    expectEachRedacts(USER_FLAGS_LED_BY_A_KEY)
    expectEachRedacts(USER_FLAGS_LED_BY_A_KEY.map(([, redacted]) => [redacted, redacted]))
  })

  test('draws no password of punctuation alone, redacted once or twice', () => {
    for (const text of VALUES_OF_NO_ASCII_WORD_CHARACTER) {
      const once = redactSecrets(text)
      for (const result of [once, redactSecrets(once)]) {
        for (const secret of PUNCTUATION_SECRETS) expect(result, JSON.stringify(text)).not.toContain(secret)
      }
    }
  })

  test('finds each user flag\'s password after the first colon of its value', () => {
    expect(redactSecrets('curl -u bob:hunter2 https://h')).toBe(`curl -u bob:${R} https://h`)
    expect(redactSecrets('curl --user=--user=bob:pw x')).not.toContain('pw')
  })
})

/**
 * Values a mark changes for a second reading, each with the secrets it holds: a quoted user value led by a credential
 * key, whose bare value covers the closing quote; a quoted credential value holding a blank inside a user value; and a
 * quote left open, which a key word glued to another key's separator bounds.
 */
const VALUES_A_MARK_CHANGES_FOR_A_SECOND_READING: ReadonlyArray<readonly [text: string, secrets: readonly string[]]> = [
  ['curl -u "pwd=:hunter2" https://host', ['hunter2']],
  ['curl -u \'pwd=:hunter2\' https://host', ['hunter2']],
  ['curl -u `pwd=:hunter2` https://host', ['hunter2']],
  ['curl --user "api_key=:hunter2" https://host', ['hunter2']],
  ['curl --user="bob_token=:hunter2" https://host', ['hunter2']],
  ['curl -u "pwd%3D:hunter2" https://host', ['hunter2']],
  ['docker login -u \\"pwd=:hunter2\\" https://host', ['hunter2']],
  ['curl -u "token=bob:hunter2" https://host', ['hunter2']],
  ['curl --user=--password="a b"x:y next', ['a b', ':y']],
  ['password: \'abc,token :--secret hunter2', ['abc', 'hunter2']],
  ['password: "abc,token =--api-key hunter2', ['abc', 'hunter2']],
  ['token: "hunter1,pwd :--token hunter2', ['hunter1', 'hunter2']],
]

const USER_FLAG_FORMS = ['-u ', '-u\t', '--user ', '--user=']
const USER_VALUE_QUOTES = ['"', '\'', '`', '\\"']
const KEY_LED_USER_PARTS = ['pwd=', 'api_key=', 'pwd%3D', 'token=bob']

/** `curl` with a quoted user value of each flag form, quote and user part led by a credential key, its password `hunter2`. */
const quotedUserValuesLedByAKey = (): string[] =>
  USER_FLAG_FORMS.flatMap(flag => USER_VALUE_QUOTES.flatMap(quote => KEY_LED_USER_PARTS.map(userPart => `curl ${flag}${quote}${userPart}:hunter2${quote} https://host`)))

/** Why `text` redacts wrongly: a second redaction changes its result, or a result draws one of `secrets`. */
function secondReadingProblems(text: string, secrets: readonly string[]): string[] {
  const once = redactSecrets(text)
  const twice = redactSecrets(once)
  const problems = twice === once ? [] : [`${JSON.stringify(once)} redacts again to ${JSON.stringify(twice)}`]
  for (const result of [once, twice, redactedLine(text)]) {
    for (const secret of secrets) if (result.includes(secret)) problems.push(`${JSON.stringify(result)} draws ${JSON.stringify(secret)}`)
  }
  return problems
}

describe('a value a mark changes for a second reading', () => {
  test('draws none of its secrets, redacted once, twice or as a row, and redacts its result to itself', () => {
    for (const [text, secrets] of VALUES_A_MARK_CHANGES_FOR_A_SECOND_READING) expect(secondReadingProblems(text, secrets), JSON.stringify(text)).toEqual([])
  })

  test('draws no password and redacts to itself for a quoted user value led by a key, in every user flag form and quote', () => {
    const failing = quotedUserValuesLedByAKey().filter(text => secondReadingProblems(text, ['hunter2']).length > 0)
    expect(failing, failing.map(text => JSON.stringify(text)).join('\n')).toEqual([])
  })
})

/** Credential keys in paired typographic quotes, as text pasted from a document or a chat writes them. */
const TYPOGRAPHIC_KEYS: readonly Redacts[] = [
  ['“token”: “hunter2”', `“token”: ${R}`],
  ['‘password’: ‘hunter2’', `‘password’: ${R}`],
  ['“password”=hunter2', `“password”=${R}`],
  ['‘token’=hunter2 next', `‘token’=${R} next`],
  ['password: !Qx7#a “token”: “hunter2”', `password: ${R} “token”: ${R}`],
]

/** Keys in paired typographic quotes right after a word, as a key in ASCII quotes may stand. */
const TYPOGRAPHIC_KEYS_AFTER_A_WORD: readonly Redacts[] = [
  ['x“token”: “hunter2”', `x“token”: ${R}`],
  ['secret=x‘api_key’=AbCdEf123 next', `secret=${R} next`],
  ['user bob“password”= hunter2', `user bob“password”= ${R}`],
]

/** Prose whose apostrophes stand where a closing quote could, with no opening quote paired to them. */
const APOSTROPHE_PROSE = ['the users’ password’: n/a', 'it’s the admins’ token’: none', 'don’t print the team’s token']

describe('a credential key in typographic quotes', () => {
  test('is a key when its quotes pair, and its value is redacted', () => {
    expectEachRedacts(TYPOGRAPHIC_KEYS)
    expectEachRedacts(TYPOGRAPHIC_KEYS, redactedLine)
  })

  test('is a key right after a word, its quotes setting it apart as ASCII quotes do', () => {
    expectEachRedacts(TYPOGRAPHIC_KEYS_AFTER_A_WORD)
  })

  test('is no key behind a lone apostrophe, which prose writes and no quote opened', () => {
    expectEachDrawnAsWritten(APOSTROPHE_PROSE)
  })
})

/** Credential keys in guillemets, as French, Russian or German quoting writes them, each before its value. */
const GUILLEMET_KEYS: readonly RedactsAsTextAndRow[] = [
  ['«password»: hunter2', `«password»: ${R}`, `«password»: ${R}`],
  ['‹token›=abc', `‹token›=${R}`, `‹token›=${R}`],
  ['«api_key» = "hunter2" next', `«api_key» = "${R}" next`, `«api_key» = "${R}" next`],
  ['x«token»: hunter2 next', `x«token»: ${R} next`, `x«token»: ${R} next`],
  ['password: !Qx7#a ‹token›: hunter2', `password: ${R} ‹token›: ${R}`, `password: ${R} ‹token›: ${R}`],
  ['| «password»: | hunter2 |', `| «password»: | ${R} |`, `| «password»: | ${R} |`],
  ['«password»:\n  hunter2', `«password»:\n  ${R}`, `«password»:   ${R}`],
]

/** Guillemets around a word with no separator after them, as prose writes them, and around a mark. */
const GUILLEMET_WORDS_DRAWN = ['«password» is required', '‹token› rotates weekly', 'the «token» field: see the docs', `${R}: x`, `${R}=x ‹${R}›: y`]

describe('a credential key in guillemets', () => {
  test('is a key as one in typographic quotes is, and its value is redacted, in redactSecrets and redactedLine, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(GUILLEMET_KEYS)
  })

  test('is no key without a separator after it, and a mark in guillemets names none', () => {
    expectEachDrawnAsWrittenAsTextAndRow(GUILLEMET_WORDS_DRAWN)
  })
})

/** `{"password": "hunter2secretXYZ"}` with each quote escaped by `count` backslashes, as JSON nested that deep writes it. */
const escapedJson = (count: number, value: string): string => `{${backslashes(count)}"password${backslashes(count)}": ${backslashes(count)}"${value}${backslashes(count)}"}`

const ESCAPE_DEPTHS = [0, 1, 2, 5, 7, 16]

/** Quoted values holding quotes escaped deeper than the quotes around them. */
const VALUES_HOLDING_ESCAPED_QUOTES: readonly Redacts[] = [
  [String.raw`"password": "\"!Qx7#a\""`, `"password": "${R}"`],
  [String.raw`{"token": "a\"b", "user": "bob"}`, `{"token": "${R}", "user": "bob"}`],
  [String.raw`{\"token\":\"a\\\"b\"}`, String.raw`{\"token\":\"${R}\"}`],
  [String.raw`password: 'it\'s mine' next`, `password: '${R}' next`],
]

/** Quoted values that a key after white space ends, whose own opening quote never closes the value before it. */
const QUOTED_VALUES_BEFORE_A_QUOTED_KEY: readonly Redacts[] = [
  ['password: "abc def "token": x', `password: "${R} "token": ${R}`],
  ['"token":""hunter1 y\t`"password": \'hunter2\')', `"token":"${R}\t\`"password": '${R}')`],
]

/** Quoted credentials holding no ASCII letter or digit, right before a second credential key with no blank between. */
const QUOTED_VALUES_OF_NO_ASCII_WORD_CHARACTER_BEFORE_A_KEY: ReadonlyArray<{ text: string; secondKey: string }> = [
  { text: '{"password":"пароль","token":"hunter2"}', secondKey: 'token' },
  { text: '{"password":"!@#","token":"hunter2"}', secondKey: 'token' },
  { text: '[{"password":"!@#"},{"token":"hunter2"}]', secondKey: 'token' },
  { text: '{"password":"סיסמה","api_key":"AbCdEf123"}', secondKey: 'api_key' },
  { text: '{"db_password":"密码","api_token":"AbCdEf123"}', secondKey: 'api_token' },
  { text: '{\'password\':\'пароль\',\'token\':\'hunter2\'}', secondKey: 'token' },
  { text: 'password="пароль";token="hunter2"', secondKey: 'token' },
  { text: '{"password":"пароль"}{"token":"hunter2"}', secondKey: 'token' },
  { text: 'password: "!@#"(token=$$) next', secondKey: 'token' },
]

const NO_ASCII_WORD_CHARACTER_SECRETS = ['пароль', 'סיסמה', '密码', '!@#', '$$', 'hunter2', 'AbCdEf123']

/** Quoted values holding a key whose own value is the word after a blank: that word is a value, so it never ends the quote. */
const QUOTED_VALUES_HOLDING_A_KEY_BEFORE_ITS_VALUE: readonly Redacts[] = [
  ['password: "abc,pwd= token: x', `password: "${R}`],
  ['password: "abc,pwd= token: x" next', `password: "${R}" next`],
  ['curl -u \\"bob:pw,pwd=\t\\")--user x', `curl -u \\"bob:${R}\\"${R}`],
]

/** Quoted values holding a key whose own value would run past their closing quote: it stops there, and the quote and the text after it stay drawn. */
const QUOTED_VALUES_HOLDING_A_KEY_PAST_THEIR_CLOSE: readonly Redacts[] = [
  ['DB_PASSWORD=\'abc,token: x\\\'\' next', `DB_PASSWORD='${R}' next`],
  ['curl -u \'token: "pw"\' next', `curl -u 'token:${R}' next`],
  [`password: abc${NO_BREAK_SPACE}token: "x y" next`, `password: ${R} "${R}" next`],
]

/** Credential keys inside another credential's quoted value, each of whose values stops at that value's closing quote. */
const KEYS_INSIDE_A_QUOTED_CREDENTIAL: readonly Redacts[] = [
  ['{"secret": "API_KEY=abc", "x": 1}', `{"secret": "${R}", "x": 1}`],
  ['{"api_key": "pwd=abc", "token": "xyz"}', `{"api_key": "${R}", "token": "${R}"}`],
  ['{"secret": "token: abc def", "x": 1}', `{"secret": "${R}", "x": 1}`],
  ['{"secret": "token=\'abc\'def", "x": 1}', `{"secret": "${R}", "x": 1}`],
  [String.raw`{\"secret\": \"API_KEY=abc\", \"x\": 1}`, String.raw`{\"secret\": \"${R}\", \"x\": 1}`],
  ['secret: "password=\'abc\'def x" next', `secret: "${R}" next`],
  ['curl -u \'token=abc:pw\' next', `curl -u 'token=${R}' next`],
]

/**
 * Quoted values whose closing quote a word character or a quote glues to more text, or that an apostrophe glues to more
 * text with no closing quote after it: each runs on to the next space or tab.
 */
const QUOTED_VALUES_GLUED_TO_MORE_TEXT: readonly Redacts[] = [
  ['PASSWORD="abc"def next', `PASSWORD="${R} next`],
  ['TOKEN=\'abc\'def', `TOKEN='${R}`],
  ['PASSWORD="abc"\'def\' next', `PASSWORD="${R} next`],
  ['PASSWORD=\'abc\'"def" next', `PASSWORD='${R} next`],
  ['password=`abc`def next', `password=\`${R} next`],
  ['PASSWORD=`abc`\'def\' next', `PASSWORD=\`${R} next`],
  [String.raw`PASSWORD="abc"\"def\" next`, `PASSWORD="${R} next`],
  ['password: "a b"c d', `password: "${R} d`],
  ['password: "abc!"def next', `password: "${R} next`],
  ['password: \'abc \'def\' next', `password: '${R} next`],
  ['password: "пароль"тест next', `password: "${R} next`],
]

/** Quoted values a closing quote ends: punctuation stands right after it, or a credential key, after any quote opening that key. */
const VALUES_ENDING_AT_A_CLOSING_QUOTE: readonly Redacts[] = [
  ['{"password": "abc", "x": 1}', `{"password": "${R}", "x": 1}`],
  ['password: "hunter1"token: hunter2 next', `password: "${R}"token: ${R} next`],
  ['password: \'a\'pwd: b next', `password: '${R}'pwd: ${R} next`],
  ['password: "a""token": b next', `password: "${R}""token": ${R} next`],
  [String.raw`password: "a"\"token\": b next`, String.raw`password: "${R}"\"token\": ${R} next`],
  ['password: `a`\'api_key\'=b next', `password: \`${R}\`'api_key'=${R} next`],
  ['password: "a"--token b next', `password: "${R}"--token ${R} next`],
]

/** Quoted values holding an apostrophe, which closes none of them. */
const QUOTED_VALUES_HOLDING_AN_APOSTROPHE: readonly Redacts[] = [
  ['password: \'it\'s mine\' next', `password: '${R}' next`],
  ['password: \'don\'t\' next', `password: '${R}' next`],
  ['token=`the user`s key` next', `token=\`${R}\` next`],
]

/** Expects each text to redact to its pair in redactSecrets and redactedLine, a settled text that redacts to itself. */
function expectEachRedactsToASettledText(cases: readonly Redacts[]): void {
  expectEachRedacts(cases)
  expectEachRedacts(cases, redactedLine)
  expectEachRedacts(cases.map(([, redacted]) => [redacted, redacted]))
}

describe('a quoted value', () => {
  for (const [name, redact] of [['redactSecrets', redactSecrets], ['redactedLine', redactedLine]] as const) {
    test(`${name} closes at its quote when it holds no ASCII letter or digit, and keeps the key after it`, () => {
      for (const { text, secondKey } of QUOTED_VALUES_OF_NO_ASCII_WORD_CHARACTER_BEFORE_A_KEY) {
        const result = redact(text)
        for (const secret of NO_ASCII_WORD_CHARACTER_SECRETS) expect(result, JSON.stringify(text)).not.toContain(secret)
        expect(result, JSON.stringify(text)).toContain(secondKey)
      }
    })
  }

  test('runs on past a key word that is another key\'s value, which no second redaction then reads as a key', () => {
    expectEachRedacts(QUOTED_VALUES_HOLDING_A_KEY_BEFORE_ITS_VALUE)
    expectEachRedacts(QUOTED_VALUES_HOLDING_A_KEY_BEFORE_ITS_VALUE.map(([, redacted]) => [redacted, redacted]))
  })

  test('stops the value of a key inside it at its closing quote, which stays drawn with the text after it', () => {
    expectEachRedactsToASettledText(QUOTED_VALUES_HOLDING_A_KEY_PAST_THEIR_CLOSE)
    expectEachRedactsToASettledText(KEYS_INSIDE_A_QUOTED_CREDENTIAL)
  })

  test('runs on to the next space or tab past a closing quote or an apostrophe that glues it to more text', () => {
    expectEachRedactsToASettledText(QUOTED_VALUES_GLUED_TO_MORE_TEXT)
  })

  test('ends at its closing quote before punctuation or a credential key, which keeps its own value redacted', () => {
    expectEachRedactsToASettledText(VALUES_ENDING_AT_A_CLOSING_QUOTE)
  })

  test('closes at no apostrophe it holds', () => {
    expectEachRedactsToASettledText(QUOTED_VALUES_HOLDING_AN_APOSTROPHE)
  })

  test('closes at the quote escaped as its opening quote is, up to sixteen backslashes deep', () => {
    expectEachRedacts(ESCAPE_DEPTHS.map(depth => [escapedJson(depth, 'hunter2secretXYZ'), escapedJson(depth, R)]))
  })

  test('holds a quote escaped otherwise, as `\\"` inside `"…"`', () => {
    expectEachRedacts(VALUES_HOLDING_ESCAPED_QUOTES)
  })

  test('closes only before the white space ahead of the next key, never at the quote opening that key', () => {
    expectEachRedacts(QUOTED_VALUES_BEFORE_A_QUOTED_KEY)
  })
})

/** Credential keys whose names run past 64 characters before the word naming the credential. */
const LONG_CREDENTIAL_KEYS: readonly Redacts[] = [
  ['spring.security.oauth2.client.registration.my-company-provider.client-secret=AbCdEf123', `spring.security.oauth2.client.registration.my-company-provider.client-secret=${R}`],
  [`${'a'.repeat(200)}_token: hunter2`, `${'a'.repeat(200)}_token: ${R}`],
  [`password: !Qx7#a (${'a'.repeat(65)}token: hunter2)`, `password: ${R} (${'a'.repeat(65)}token: ${R}`],
]

describe('a credential key with a long name', () => {
  test('is a key however many characters stand before the word naming the credential', () => {
    expectEachRedacts(LONG_CREDENTIAL_KEYS)
    expectEachRedacts(LONG_CREDENTIAL_KEYS, redactedLine)
  })
})

const VALUES_BEFORE_A_KEY_ON_THE_NEXT_LINE: readonly Redacts[] = [
  ['password:\n  (token: hunter2)', `password:\n  (token: ${R}`],
  ['password:\n  hunter1 {token: hunter2}', `password:\n  ${R} {token: ${R}`],
]

const KEYS_A_BRACKET_OPENS_ON_THE_NEXT_LINE: readonly Redacts[] = [
  ['password:\n  (token:\n    hunter2', `password:\n  (token:\n    ${R}`],
  ['Authorization: Bearer\n{token:\n  hunter2', `Authorization: ${R}\n{token:\n  ${R}`],
]

const TAGGED_VALUES_ON_THE_NEXT_LINE: readonly Redacts[] = [
  ['password:\n  !!str hunter2', `password:\n  ${R} ${R}`],
  ['password:\n  &pw hunter2', `password:\n  ${R} ${R}`],
]

/** A value on the line below its key, or its scheme, that only reads as a key until a token shape covers that key. */
const KEYS_A_TOKEN_SHAPE_COVERS_ON_THE_NEXT_LINE: readonly Redacts[] = [
  ['password:\n  sk-ant-abc123token=xyz', `password:\n  ${R}`],
  ['password:\n  AKIAIOSFODNN7EXAMPLE-token=xyz', `password:\n  ${R}`],
  ['Authorization: Bearer\nsk-ant-abc123token=xyz', `Authorization: Bearer\n${R}`],
]

/** Flags on the line below a key or scheme whose first dash a diff marker could be: each flag's value redacted with the line's first word. */
const FLAGS_ON_THE_NEXT_LINE: readonly Redacts[] = [
  ['password:\n> --user bob:hunter2', `password:\n> -${R} bob:${R}`],
  ['password:\n--token hunter2 next', `password:\n-${R} ${R} next`],
  ['Authorization: Bearer\n-u bob:hunter2', `Authorization: Bearer\n-${R} bob:${R}`],
]

/** Lines read for the value the line above leaves them, holding a scheme and its token, or a key a header's word ends at. */
const VALUE_LINES_HOLDING_OTHER_SECRETS: readonly Redacts[] = [
  ['ApiKey\nBearer abcdef123456', `ApiKey\n${R} ${R}`],
  ['Authorization:\nx DB_PASSWORD="hunter 2"', `Authorization:\nx ${R}"${R}"`],
]

describe('a value on the line below its key', () => {
  test('ends before a key that line names, which keeps its own value redacted, and holds that key once the row joins the lines', () => {
    expectEachRedacts(VALUES_BEFORE_A_KEY_ON_THE_NEXT_LINE)
    expect(redactedLine('password:\n  (token: hunter2)')).toBe(`password:   ${R} ${R}`)
  })

  test('is never a key a bracket opens, whose own value may then stand on the line below it', () => {
    expectEachRedacts(KEYS_A_BRACKET_OPENS_ON_THE_NEXT_LINE)
  })

  test('is redacted with a tag or an anchor before it', () => {
    expectEachRedacts(TAGGED_VALUES_ON_THE_NEXT_LINE)
  })

  test('is redacted whole when a token shape covers the key it seems to name', () => {
    expectEachRedacts(KEYS_A_TOKEN_SHAPE_COVERS_ON_THE_NEXT_LINE)
  })

  test('is redacted with the value of a flag whose first dash reads as a diff marker', () => {
    expectEachRedacts(FLAGS_ON_THE_NEXT_LINE)
  })

  test('takes none of the token shapes, keys and headers of its line away, each still redacted', () => {
    expectEachRedacts(VALUE_LINES_HOLDING_OTHER_SECRETS)
  })
})

/** A secret a blank NFKC keeps sets apart from its key, header or scheme word, and the text before it that stays drawn. */
const BLANK_SEPARATED_SECRETS: ReadonlyArray<[string, string]> = [
  [`DB_PASSWORD=${OGHAM_SPACE_MARK}hunter2`, 'DB_PASSWORD='],
  [`password:${OGHAM_SPACE_MARK}hunter2`, 'password:'],
  [`"password":${OGHAM_SPACE_MARK}"hunter2"`, '"password":'],
  [`password:\n${OGHAM_SPACE_MARK}hunter2`, 'password:'],
  [`Authorization: Bearer${OGHAM_SPACE_MARK}abcdef123456`, 'Authorization:'],
  [`Authorization:${OGHAM_SPACE_MARK}abcdef123456`, 'Authorization:'],
  [`Authorization: Bearer\n${OGHAM_SPACE_MARK}abcdef123456`, 'Authorization:'],
  [`bearer${OGHAM_SPACE_MARK}abcdef123456`, 'bearer'],
  [`ApiKey${OGHAM_SPACE_MARK}abcdef123456`, 'ApiKey'],
  [`bearer${BRAILLE_PATTERN_BLANK}abcdef123456`, 'bearer'],
  [`ApiKey${BRAILLE_PATTERN_BLANK}abcdef123456`, 'ApiKey'],
  [`password:${BRAILLE_PATTERN_BLANK}hunter2`, 'password:'],
  [`Authorization:${BRAILLE_PATTERN_BLANK}Bearer${BRAILLE_PATTERN_BLANK}abcdef123456`, 'Authorization:'],
  [`token\t${OGHAM_SPACE_MARK}=${BRAILLE_PATTERN_BLANK}\thunter2 next`, 'token'],
  [`Authorization: Bearer\nE${OGHAM_SPACE_MARK.repeat(7)}abcdef123456`, 'Authorization:'],
  [`password:\n+${OGHAM_SPACE_MARK}${BRAILLE_PATTERN_BLANK}hunter2`, 'password:'],
  [`password: |\n${OGHAM_SPACE_MARK}${OGHAM_SPACE_MARK}hunter2`, 'password:'],
  [`password:${OGHAM_SPACE_MARK}|\n  hunter2`, 'password:'],
  [`--token${NO_BREAK_SPACE}hunter2`, '--token'],
  [`Authorization: Bearer${NO_BREAK_SPACE}abcdef123456`, 'Authorization: Bearer'],
  [`Authorization:${NO_BREAK_SPACE}Basic${IDEOGRAPHIC_SPACE}abcdef123456`, 'Authorization: Basic'],
  [`Authorization: Token${OGHAM_SPACE_MARK}${OGHAM_SPACE_MARK}hunter2`, 'Authorization: Token'],
]

/** Characters no `\s` matches that a terminal font may draw as an empty cell: U+FFFC, an unassigned and a private-use code point. */
const EMPTY_CELL_CHARACTERS = ['\u{fffc}', '\u{181a}', '\u{f87a}']

/** A secret `<c>` sets apart from its key, header or scheme word, and the text before it that stays drawn. */
const EMPTY_CELL_SEPARATED_SECRETS: ReadonlyArray<[string, string]> = [
  ['bearer<c>abcdef123456', 'bearer'],
  ['ApiKey<c>abcdef123456', 'ApiKey'],
  ['token<c>=<c>hunter2', 'token'],
  ['"password"<c>:<c>"hunter2"', '"password"'],
  ['DB_PASSWORD<c>=<c>hunter2', 'DB_PASSWORD'],
  ['password:<c>\n<c>hunter2', 'password:'],
  ['bearer<c>\n<c>abcdef123456', 'bearer'],
  ['Authorization: Bearer<c>\n<c>abcdef123456', 'Authorization:'],
  ['password:<c>&pw<c>|\n<c><c>hunter2', 'password:'],
  ['secret:<c>|-\n<c><c>hunter2', 'secret:'],
  ['Authorization: Bearer\nE<c><c>abcdef123456', 'Authorization:'],
  ['password:\n+<c>hunter2', 'password:'],
]

/** Each template of EMPTY_CELL_SEPARATED_SECRETS with each of EMPTY_CELL_CHARACTERS in place of `<c>`. */
const emptyCellSeparatedSecrets = (): Array<[string, string]> =>
  EMPTY_CELL_CHARACTERS.flatMap(character => EMPTY_CELL_SEPARATED_SECRETS.map(([template, kept]): [string, string] => [template.replaceAll('<c>', character), kept]))

const BYPASSES: ReadonlyArray<[string, string, string]> = [
  ['a zero-width space inside a key', 'sk-ant-\u{200b}abc123', `sk-ant-${R}`],
  ['a soft hyphen inside a key name', 'pass\u{00ad}word=hunter2', `password=${R}`],
  ['a right-to-left override before the separator', 'password\u{202e}: hunter2', `password: ${R}`],
  ['fullwidth letters', '\u{ff50}\u{ff41}\u{ff53}\u{ff53}\u{ff57}\u{ff4f}\u{ff52}\u{ff44}\u{ff1a} hunter2', `password: ${R}`],
  ['colour escape sequences around the key', '\u{1b}[31mpassword\u{1b}[0m=hunter2', `password=${R}`],
  ['a URL-escaped separator', 'login?user=bob&password%3Dhunter2', `login?user=bob&password%3D${R}`],
  ['the value on the next line', 'password:\n  hunter2', `password:\n  ${R}`],
  ['a CR LF before the value', 'password:\r\nhunter2', `password:\n${R}`],
  ['the credential on the line after its scheme', 'Authorization:\n Bearer abc', `Authorization:\n Bearer ${R}`],
  ['an escape sequence a tab ends, before the key', '\u{1b}]8;;x\tpassword=hunter2', `\tpassword=${R}`],
  ['an escape sequence a line break ends, on the line above the key', '\u{1b}]8;;x\npassword: hunter2', `\npassword: ${R}`],
]

const ONE_ROW_FIELDS: readonly Redacts[] = [
  ['password:\n\n\nhunter2 rest', `password: ${R} rest`],
  ['token\t=\tabc', `token = ${R}`],
]

const TEXTS_HOLDING_NO_SECRET = ['a\u{200b}b \u{2026} \u{ff46}\u{ff55}\u{ff4c}\u{ff4c}', `a${OGHAM_SPACE_MARK}b${BRAILLE_PATTERN_BLANK}c`, `a${EMPTY_CELL_CHARACTERS.join('b')}c`, `a${NO_BREAK_SPACE}b\u{1b}[0m\tc`, 'line one\r\nline two\n', '']

describe('what must not hide a secret from its shape', () => {
  for (const [what, text, redacted] of BYPASSES) {
    test(`redacts a secret behind ${what}`, () => {
      expect(redactSecrets(text)).toBe(redacted)
    })
  }

  test('stops a string escape sequence left open at a line break, which safeText drops whole on the one row it draws', () => {
    const text = '\u{1b}]8;;x\npassword: hunter2'
    expect(safeText(text)).toBe('')
    expect(redactSecrets(text)).toBe(`\npassword: ${R}`)
    expect(redactedLine(text)).toBe(` password: ${R}`)
  })

  test('redacts a one-row field after its line breaks are joined, as the row draws it', () => {
    expectEachRedacts(ONE_ROW_FIELDS, redactedLine)
  })

  test('reads every blank a terminal draws as white space before a value, on its line, on the line below and behind printer markers', () => {
    for (const [text, kept] of BLANK_SEPARATED_SECRETS) {
      const message = JSON.stringify(text)
      for (const redacted of [redactSecrets(text), redactedLine(text)]) {
        for (const secret of ['hunter2', 'abcdef123456']) expect(redacted, message).not.toContain(secret)
        expect(redacted, message).toContain(kept)
      }
    }
  })

  test('reads every character a font may draw as an empty cell as white space before a value, on its line, on the line below and behind printer markers', () => {
    for (const [text, kept] of emptyCellSeparatedSecrets()) {
      const message = JSON.stringify(text)
      for (const redacted of [redactSecrets(text), redactedLine(text)]) {
        for (const secret of ['hunter2', 'abcdef123456']) expect(redacted, message).not.toContain(secret)
        expect(redacted, message).toContain(kept)
      }
    }
  })

  test('returns a text holding no secret exactly as given, hidden characters and all', () => {
    expectEachDrawnAsWritten(TEXTS_HOLDING_NO_SECRET)
  })

  test('redacts its own output to the same text', () => {
    const once = redactSecrets(LEAKY_LOG)
    expect(redactSecrets(once)).toBe(once)
  })
})

/** Spacing diacritics, each of which NFKC writes as a space carrying a combining mark, and a terminal draws as one glyph. */
const SPACING_DIACRITICS = ['\u{b4}', '\u{a8}', '\u{af}', '\u{b8}', '\u{2d8}', '\u{2d9}', '\u{2da}', '\u{2db}', '\u{2dc}', '\u{2dd}', '\u{203e}']
const COMBINING_ACUTE_ACCENT = '\u{301}'

/** Credentials a spacing diacritic, or a blank carrying a combining mark, joins, each redacted whole. */
const CREDENTIALS_A_SPACING_DIACRITIC_JOINS: readonly RedactsAsTextAndRow[] = [
  ...SPACING_DIACRITICS.map((diacritic): RedactsAsTextAndRow => [`password: abc${diacritic}def next`, `password: ${R} next`, `password: ${R} next`]),
  [`password: abc ${COMBINING_ACUTE_ACCENT}def next`, `password: ${R} next`, `password: ${R} next`],
  [`password: abc${NO_BREAK_SPACE}\u{308}${COMBINING_ACUTE_ACCENT}def next`, `password: ${R} next`, `password: ${R} next`],
  ['--token abc\u{b8}def next', `--token ${R} next`, `--token ${R} next`],
  ['curl -u bob:abc\u{a8}def https://host', `curl -u bob:${R} https://host`, `curl -u bob:${R} https://host`],
  ['retrying with Bearer abc\u{b4}def123 after 401', `retrying with Bearer ${R} after 401`, `retrying with Bearer ${R} after 401`],
  ['Bearer\u{b4}abc123def', `Bearer ${R}`, `Bearer ${R}`],
  ['Authorization: Bearer abc\u{2dd}def123', `Authorization: Bearer ${R}`, `Authorization: Bearer ${R}`],
]

/** Texts whose spacing diacritics join no credential: no secret, so each comes back exactly as given. */
const SPACING_DIACRITICS_IN_PROSE = ['naïve café \u{b4}quoted\u{b4} text', 'the \u{a8} and \u{b8} marks, \u{2d8}\u{2dd} and \u{203e}', 'password\u{b4}s are rotated']

/** A text whose secret is redacted, a spacing diacritic on another line then drawn as a space, as a soft blank draws. */
const SPACING_DIACRITIC_BESIDE_A_SECRET: Redacts = ['password: x\nnaïve café \u{b4}quoted\u{b4} text', `password: ${R}\nnaïve café  quoted  text`]

/** Run files holding spacing diacritics: a credential one joins redacted whole, every other one drawn as a space. */
const RUN_FILES_HOLDING_SPACING_DIACRITICS: readonly Redacts[] = [
  ['password: abc\u{b4}def *next*', `password: ${R} *next*`],
  ['password: hunter2\n\nnaïve café \u{b4}quoted\u{b4} *text*', `password: ${R}\n\nnaïve café  quoted  *text*`],
  ['café \u{b4}s password: hunter2 *x*', `café  s password: ${R} *x*`],
  [`café  ${COMBINING_ACUTE_ACCENT}s password: hunter2 *x*`, `café  s password: ${R} *x*`],
]

describe('a spacing diacritic or a blank carrying a combining mark', () => {
  test('joins the characters on either side of it, so a credential holding one is redacted whole, in redactSecrets and redactedLine, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(CREDENTIALS_A_SPACING_DIACRITIC_JOINS)
  })

  test('leaves a text holding no secret exactly as given', () => {
    expectEachDrawnAsWrittenAsTextAndRow(SPACING_DIACRITICS_IN_PROSE)
  })

  test('draws as a space in a text whose secret is redacted, as a soft blank does', () => {
    expectEachRedacts([SPACING_DIACRITIC_BESIDE_A_SECRET])
  })

  test('is redacted with the credential it joins in a run file the deck draws, and drawn as a space elsewhere in it', () => {
    expectEachRedacts(RUN_FILES_HOLDING_SPACING_DIACRITICS, drawnRunFile)
  })
})

/** Credentials whose characters soft blanks join, after a scheme or as an Authorization value, each redacted whole. */
const CREDENTIALS_SOFT_BLANKS_JOIN: readonly RedactsAsTextAndRow[] = [
  [`Bearer abc${NO_BREAK_SPACE}def123`, `Bearer ${R}`, `Bearer ${R}`],
  [`retrying with Bearer abc${OGHAM_SPACE_MARK}${BRAILLE_PATTERN_BLANK}def123 after 401`, `retrying with Bearer ${R} after 401`, `retrying with Bearer ${R} after 401`],
  [`sent ApiKey abc${IDEOGRAPHIC_SPACE}def123 to the cluster`, `sent ApiKey ${R} to the cluster`, `sent ApiKey ${R} to the cluster`],
  [`Authorization: abcdef123456zz${NO_BREAK_SPACE}zz99`, `Authorization: ${R}`, `Authorization: ${R}`],
  [`Authorization: Bearer abc${NO_BREAK_SPACE}def123 next`, `Authorization: Bearer ${R} next`, `Authorization: Bearer ${R} next`],
  [`Authorization: Custom abcdef123456${NO_BREAK_SPACE}zz99 next`, `Authorization: Custom ${R} next`, `Authorization: Custom ${R} next`],
  [`Authorization: token=abc${NO_BREAK_SPACE}mytoken==`, `Authorization: ${R}`, `Authorization: ${R}`],
  [`Authorization:\n  abcdef123456${NO_BREAK_SPACE}zz99`, `Authorization:\n  ${R}`, `Authorization:   ${R}`],
  [`Authorization:\n  Bearer abc${NO_BREAK_SPACE}def123`, `Authorization:\n  Bearer ${R}`, `Authorization:   Bearer ${R}`],
]

/** A known scheme a soft blank sets apart from its credential in an Authorization value: the scheme stays drawn. */
const SCHEMES_A_SOFT_BLANK_SETS_APART: readonly RedactsAsTextAndRow[] = [
  [`Authorization: Bearer${NO_BREAK_SPACE}tok123abc`, `Authorization: Bearer ${R}`, `Authorization: Bearer ${R}`],
  [`Authorization: Bearer${NO_BREAK_SPACE}tok123abc${NO_BREAK_SPACE}zz99 next`, `Authorization: Bearer ${R} next`, `Authorization: Bearer ${R} next`],
  [`Proxy-Authorization: Basic${BRAILLE_PATTERN_BLANK}${BRAILLE_PATTERN_BLANK}dXNlcjpwYXNz`, `Proxy-Authorization: Basic  ${R}`, `Proxy-Authorization: Basic  ${R}`],
  [`"Authorization": "Token${NO_BREAK_SPACE}abc"`, `"Authorization": "Token ${R}"`, `"Authorization": "Token ${R}"`],
  [`Authorization:\n  Bearer${NO_BREAK_SPACE}tok123abc`, `Authorization:\n  Bearer ${R}`, `Authorization:   Bearer ${R}`],
]

/** Words an ASCII space sets apart from a credential after a scheme: no part of it, they stay drawn. */
const WORDS_A_SPACE_SETS_APART_FROM_A_CREDENTIAL: readonly Redacts[] = [
  ['Bearer abc def123', `Bearer ${R} def123`],
  ['Authorization: Bearer abc def123', `Authorization: Bearer ${R} def123`],
]

/**
 * Authorization values whose credential soft blanks split into parts each too short to read as one, after an unknown
 * scheme or as a first word before another: read joined, each reads as a credential and is redacted whole.
 */
const AUTHORIZATION_CREDENTIALS_SOFT_BLANKS_SPLIT_SHORT: readonly RedactsAsTextAndRow[] = [
  [`Authorization: Custom abcdef${NO_BREAK_SPACE}123456`, `Authorization: Custom ${R}`, `Authorization: Custom ${R}`],
  [`Authorization: abcdef${NO_BREAK_SPACE}123456 next`, `Authorization: ${R} next`, `Authorization: ${R} next`],
  [`Authorization:\n  Custom abcdef${NO_BREAK_SPACE}123456`, `Authorization:\n  Custom ${R}`, `Authorization:   Custom ${R}`],
  [`Proxy-Authorization: Custom abc${NO_BREAK_SPACE}def${NO_BREAK_SPACE}123456`, `Proxy-Authorization: Custom ${R}`, `Proxy-Authorization: Custom ${R}`],
  [`Authorization: Custom abc${OGHAM_SPACE_MARK}${BRAILLE_PATTERN_BLANK}def${IDEOGRAPHIC_SPACE}123456 next`, `Authorization: Custom ${R} next`, `Authorization: Custom ${R} next`],
]

/** Prose after the word Authorization whose words soft blanks join, none reading as a credential, joined or apart. */
const AUTHORIZATION_PROSE_SOFT_BLANKS_JOIN = [
  `Merge authorization: when${NO_BREAK_SPACE}this run ends`, `the authorization: none${NO_BREAK_SPACE}was sent`, `Authorization: Custom header${NO_BREAK_SPACE}missing`,
  `Authorization: required${NO_BREAK_SPACE}everywhere here`,
]

describe('a credential whose characters soft blanks join', () => {
  test('is redacted whole after a scheme or as an Authorization value, in redactSecrets and redactedLine, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(CREDENTIALS_SOFT_BLANKS_JOIN)
  })

  test('reads as a credential joined when soft blanks split it into parts too short to read as one, in redactSecrets and redactedLine, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(AUTHORIZATION_CREDENTIALS_SOFT_BLANKS_SPLIT_SHORT)
  })

  test('keeps a known scheme drawn that a soft blank after it sets apart, in redactSecrets and redactedLine, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(SCHEMES_A_SOFT_BLANK_SETS_APART)
  })

  test('still ends at an ASCII space', () => {
    expectEachRedacts(WORDS_A_SPACE_SETS_APART_FROM_A_CREDENTIAL)
  })

  test('leaves prose after the word Authorization as written', () => {
    expectEachDrawnAsWritten(AUTHORIZATION_PROSE_SOFT_BLANKS_JOIN)
  })
})

type SplitCase = { text: string; credential: string; redacted: string }

const OPAQUE_TOKEN = '9f8e7d6c5b4a3f2e1d0cOPAQUE'

/** Credentials a line break sets apart from their scheme or key, as word-wrapping printers and YAML write them. */
const SPLIT_CREDENTIALS: readonly SplitCase[] = [
  { text: `Authorization: Bearer\n  ${OPAQUE_TOKEN}`, credential: OPAQUE_TOKEN, redacted: `Authorization: Bearer\n  ${R}` },
  { text: `Authorization: Bearer \n${OPAQUE_TOKEN}`, credential: OPAQUE_TOKEN, redacted: `Authorization: Bearer \n${R}` },
  { text: 'Authorization: Basic\nZGVwbG95OnB3', credential: 'ZGVwbG95OnB3', redacted: `Authorization: Basic\n${R}` },
  { text: `Proxy-Authorization: Bearer\n${OPAQUE_TOKEN}`, credential: OPAQUE_TOKEN, redacted: `Proxy-Authorization: Bearer\n${R}` },
  { text: `X-Authorization: Token\n${OPAQUE_TOKEN}`, credential: OPAQUE_TOKEN, redacted: `X-Authorization: Token\n${R}` },
  { text: 'password: |\n  hunter2secret', credential: 'hunter2secret', redacted: `password: |\n  ${R}` },
  { text: 'password: >-\n  hunter2secret', credential: 'hunter2secret', redacted: `password: >-\n  ${R}` },
  { text: `{'Authorization': 'Bearer '\n   '${OPAQUE_TOKEN}'}`, credential: OPAQUE_TOKEN, redacted: `{'Authorization': 'Bearer '\n   '${R}'}` },
  { text: 'db:\n  password: |\n    hunter2secret\n\n    hunter2secret\n  host: localhost', credential: 'hunter2secret', redacted: `db:\n  password: |\n    ${R}\n\n    ${R}\n  host: localhost` },
  { text: `Bearer\n${OPAQUE_TOKEN}`, credential: OPAQUE_TOKEN, redacted: `Bearer\n${R}` },
  { text: `ApiKey\n${OPAQUE_TOKEN}`, credential: OPAQUE_TOKEN, redacted: `ApiKey\n${R}` },
  { text: `bearer '\n '${OPAQUE_TOKEN}'`, credential: OPAQUE_TOKEN, redacted: `bearer '\n '${R}'` },
  { text: `Authorization: Bearer\n\n  ${OPAQUE_TOKEN}`, credential: OPAQUE_TOKEN, redacted: `Authorization: Bearer\n\n  ${R}` },
  { text: 'Authorization: Bearer\nE       eyJhbGciOiJIUzI1NiJ9', credential: 'eyJhbGciOiJIUzI1NiJ9', redacted: `Authorization: Bearer\nE       ${R}` },
  { text: 'Authorization: Bearer\n+    token-value', credential: 'token-value', redacted: `Authorization: Bearer\n+    ${R}` },
  { text: 'Authorization: Bearer\n-    token-value', credential: 'token-value', redacted: `Authorization: Bearer\n-    ${R}` },
  { text: `Authorization:\n  Bearer ${OPAQUE_TOKEN}`, credential: OPAQUE_TOKEN, redacted: `Authorization:\n  Bearer ${R}` },
  { text: 'Authorization:\n  Basic ZGVwbG95OnB3', credential: 'ZGVwbG95OnB3', redacted: `Authorization:\n  Basic ${R}` },
  { text: `"Authorization": "\n  ${OPAQUE_TOKEN}"`, credential: OPAQUE_TOKEN, redacted: `"Authorization": "\n  ${R}"` },
  { text: 'password: !!str |\n  hunter2secret', credential: 'hunter2secret', redacted: `password: !!str |\n  ${R}` },
  { text: 'password: &pw |\n  hunter2secret', credential: 'hunter2secret', redacted: `password: &pw |\n  ${R}` },
  { text: 'secret: |-\n  hunter2qwerty\n  hunter2qwerty\nnext: done', credential: 'hunter2qwerty', redacted: `secret: |-\n  ${R}\n  ${R}\nnext: done` },
  { text: 'password: &pw !!str >+2 # the old one\n    hunter2secret', credential: 'hunter2secret', redacted: `password: &pw !!str >+2 # the old one\n    ${R}` },
  { text: '+  password: |\n+    hunter2secret\n+  host: localhost', credential: 'hunter2secret', redacted: `+  password: |\n+    ${R}\n+  host: localhost` },
  { text: 'Bearer\nabcPwDdef==', credential: 'abcPwDdef==', redacted: `Bearer\n${R}` },
  { text: 'Authorization: Bearer\nabcPwDdef==', credential: 'abcPwDdef==', redacted: `Authorization: Bearer\n${R}` },
  { text: 'Authorization: Bearer\n  "abcPwDdef=="', credential: 'abcPwDdef==', redacted: `Authorization: Bearer\n  "${R}"` },
  { text: 'password:\nabcPwDdef==', credential: 'abcPwDdef==', redacted: `password:\n${R}` },
]

/** Every run of four characters in `value`: a text holding none of them holds no part of `value` longer than three. */
function fourCharacterParts(value: string): string[] {
  return Array.from({ length: Math.max(0, value.length - 3) }, (_, start) => value.slice(start, start + 4))
}

/** The lines of `text` that do not hold `credential`, each at its index. */
function linesWithout(text: string, credential: string): Array<[number, string]> {
  return text.split('\n').flatMap((textLine, index): Array<[number, string]> => textLine.includes(credential) ? [] : [[index, textLine]])
}

const SCHEME_WORDS_THAT_MAY_BE_THE_CREDENTIAL: readonly Redacts[] = [
  [`Authorization: Custom\n${OPAQUE_TOKEN}`, `Authorization: ${R}\n${R}`],
  [`{'Authorization': 'Custom '\n   '${OPAQUE_TOKEN}'}`, `{'Authorization': '${R} '\n   '${R}'}`],
]

const SCHEMES_BEFORE_A_HEADER: readonly Redacts[] = [
  ['Authorization: Bearer\nAccept: */*', `Authorization: ${R}\nAccept: */*`],
  ['> Authorization: Bearer\n> Accept: */*', `> Authorization: ${R}\n> Accept: */*`],
]

const BLOCK_SCALAR_IN_ONE_ROW: Redacts = ['password: |\n  hunter2secret', `password: ${R}   ${R}`]

describe('a credential a line break sets apart from its scheme or key', () => {
  for (const { text, credential, redacted } of SPLIT_CREDENTIALS) {
    test(`shows no part of the credential in ${JSON.stringify(text)} and keeps every other line`, () => {
      const result = redactSecrets(text)
      for (const part of fourCharacterParts(credential)) expect(result, `${JSON.stringify(text)} shows ${part}`).not.toContain(part)
      const resultLines = result.split('\n')
      for (const [index, kept] of linesWithout(text, credential)) expect(resultLines[index], `${JSON.stringify(text)} line ${index}`).toBe(kept)
      expect(result, JSON.stringify(text)).toBe(redacted)
    })
  }

  test('redacts both a word alone on the header line that names no known scheme and the token on the next line, since either may be the credential', () => {
    expectEachRedacts(SCHEME_WORDS_THAT_MAY_BE_THE_CREDENTIAL)
  })

  test('takes a header on the line after a scheme for no credential, and redacts the scheme as the value', () => {
    expectEachRedacts(SCHEMES_BEFORE_A_HEADER)
  })

  test('redacts a one-row field holding a block scalar once its lines are joined', () => {
    expectEachRedacts([BLOCK_SCALAR_IN_ONE_ROW], redactedLine)
  })

  test('redacts its own output to the same text', () => {
    for (const { redacted } of SPLIT_CREDENTIALS) expect(redactSecrets(redacted), JSON.stringify(redacted)).toBe(redacted)
  })
})

/** Authorization values whose first word names no known scheme: a word redacted only when it reads as a credential. */
const AUTHORIZATION_VALUES_AFTER_AN_UNKNOWN_WORD: readonly Redacts[] = [
  ['Authorization: abcdef123456xyz expired', `Authorization: ${R} expired`],
  ['Authorization: Custom 9f8e7d6c5b4a3f2e1d0c', `Authorization: Custom ${R}`],
  ['Authorization: dXNlcjpwYXNzd29yZA== sent', `Authorization: ${R} sent`],
  ['Authorization: deadbeefcafebabe sent', `Authorization: ${R} sent`],
  ['Authorization: abcdefghijklmnop== sent', `Authorization: ${R} sent`],
  ['Authorization:\n  Custom 9f8e7d6c5b4a3f2e1d0c', `Authorization:\n  Custom ${R}`],
]

/** Authorization values of one word naming no known scheme at the end of a line read for a value, or after a private key. */
const UNKNOWN_WORDS_ENDING_A_HEADER_LINE: readonly Redacts[] = [
  ['password:\nx Authorization: abcdef123456', `password:\n${R} Authorization: ${R}`],
  ['-----BEGIN PRIVATE KEY-----x-----END PRIVATE KEY----- Authorization: abcdef123456', `-----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----- Authorization: ${R}`],
]

/** Authorization values a known scheme leads, and values of one word, redacted however short. */
const AUTHORIZATION_VALUES_AFTER_A_KNOWN_SCHEME: readonly Redacts[] = [
  ['Authorization: Bearer hunter2', `Authorization: Bearer ${R}`],
  ['Authorization: Token abc', `Authorization: Token ${R}`],
  ['Authorization: hunter2', `Authorization: ${R}`],
  ['Authorization: 12345', `Authorization: ${R}`],
]

const AUTHORIZATION_PROSE = ['Merge authorization: when this run ends', 'the authorization: none was sent', 'Authorization: Custom header missing']

/** Authorization values of one word that a key's redaction left, holding the mark of a value redacted already. */
const AUTHORIZATION_VALUES_HOLDING_A_MARK: readonly Redacts[] = [
  [`Authorization: token=${R}`, `Authorization: token=${R}`],
]

/** Words of letters and digits 12 characters long, the shortest that reads as a credential, and 11 characters long. */
const AUTHORIZATION_WORDS_AT_THE_TOKEN_LENGTH: readonly Redacts[] = [
  ['Authorization: abcdef123456 sent', `Authorization: ${R} sent`],
  ['Authorization: abcdef12345 sent', 'Authorization: abcdef12345 sent'],
  ['Authorization: Custom abcdef123456', `Authorization: Custom ${R}`],
  ['Authorization: Custom abcdef12345', 'Authorization: Custom abcdef12345'],
]

/** Authorization values whose second word is a credential assignment too short to read as a token, its value redacted as a key's. */
const AUTHORIZATION_VALUES_HOLDING_AN_ASSIGNMENT: readonly Redacts[] = [
  ['Authorization: Custom secret1=x', `Authorization: Custom secret1=${R}`],
  ['X-Authorization: Custom pwd9=abc next', `X-Authorization: Custom pwd9=${R} next`],
]

describe('an Authorization value whose first word names no known scheme', () => {
  test('redacts each of its first two words only when it reads as a credential', () => {
    expectEachRedacts(AUTHORIZATION_VALUES_AFTER_AN_UNKNOWN_WORD)
  })

  test('never reads a word holding a mark as a credential, so a key\'s redacted value stays as drawn when redacted again', () => {
    expectEachRedacts(AUTHORIZATION_VALUES_HOLDING_AN_ASSIGNMENT)
    expectEachRedacts(AUTHORIZATION_VALUES_HOLDING_AN_ASSIGNMENT.map(([, redacted]) => [redacted, redacted]))
  })

  test('draws a value of one word holding a mark as it stands, its credential redacted already', () => {
    expectEachRedacts(AUTHORIZATION_VALUES_HOLDING_A_MARK)
  })

  test('reads a word of letters and digits as a credential from 12 characters on, and draws one of 11', () => {
    expectEachRedacts(AUTHORIZATION_WORDS_AT_THE_TOKEN_LENGTH)
  })

  test('leaves prose after the word Authorization as written', () => {
    expectEachDrawnAsWritten(AUTHORIZATION_PROSE)
  })

  test('changes nothing for a known scheme or a value of one word', () => {
    expectEachRedacts(AUTHORIZATION_VALUES_AFTER_A_KNOWN_SCHEME)
  })

  test('redacts a word alone at the end of its line however the line is read', () => {
    expectEachRedacts(UNKNOWN_WORDS_ENDING_A_HEADER_LINE)
  })
})

/** A header's value, then a second Authorization header on the same line, its name and the scheme it writes, if any. */
const SECOND_HEADERS_ON_A_LINE: ReadonlyArray<{ text: string; secondHeader: string }> = [
  { text: 'Authorization: ; Authorization: Basic dXNlcjpwYXNz', secondHeader: 'Authorization: Basic' },
  { text: 'Proxy-Authorization: - Proxy-Authorization: Basic dXNlcjpwYXNz', secondHeader: 'Proxy-Authorization: Basic' },
  { text: 'authorization=; authorization=Basic dXNlcjpwYXNz', secondHeader: 'authorization=Basic' },
  { text: 'Authorization: # Authorization: Digest hunter2', secondHeader: 'Authorization: Digest' },
  { text: 'Authorization: abcdef1234567 Authorization: Basic dXNlcjpwYXNz', secondHeader: 'Authorization: Basic' },
  { text: 'Authorization: Authorization: Basic dXNlcjpwYXNz', secondHeader: 'Authorization: Basic' },
  { text: 'password=Authorization: none Authorization: Basic dXNlcjpwYXNz', secondHeader: 'Authorization: Basic' },
  { text: 'token=Authorization: x Authorization: !y', secondHeader: 'Authorization:' },
]

const SECOND_HEADER_CREDENTIALS = ['dXNlcjpwYXNz', 'hunter2', '!y']

const HEADER_HEADS = ['Authorization: ', 'Proxy-Authorization: ', 'authorization=', '"Authorization": "']
/** What may stand between two headers: nothing, punctuation, prose, a word that reads as a credential, a scheme. */
const WORDS_BEFORE_A_SECOND_HEADER = ['', '; ', '# ', '- ', 'x ', 'none ', 'abcdef1234567 ', 'Custom ', 'Basic ']
/** A second header's value, one word or a known scheme and a word, and the credential it holds. */
const SECOND_HEADER_VALUES: ReadonlyArray<readonly [value: string, credential: string]> = [
  ['dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
  ['Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
  ['Digest hunter2', 'hunter2'],
  ['!y', '!y'],
  ['Bearer !y', '!y'],
]

/** Every pairing of a first and a second header head, the words between them and the second header's value. */
function headersOnOneLine(): Array<{ text: string; credential: string }> {
  return HEADER_HEADS.flatMap(firstHead => WORDS_BEFORE_A_SECOND_HEADER.flatMap(words => HEADER_HEADS.flatMap(secondHead =>
    SECOND_HEADER_VALUES.map(([value, credential]) => ({ text: `${firstHead}${words}${secondHead}${value}${secondHead.endsWith('"') ? '"' : ''}`, credential })))))
}

describe('a second Authorization header on the line of another', () => {
  for (const [name, redact] of [['redactSecrets', redactSecrets], ['redactedLine', redactedLine]] as const) {
    test(`${name} is never the first header's value: it keeps its name and scheme and redacts its own credential`, () => {
      for (const { text, secondHeader } of SECOND_HEADERS_ON_A_LINE) {
        const message = JSON.stringify(text)
        const result = redact(text)
        for (const credential of SECOND_HEADER_CREDENTIALS) expect(result, message).not.toContain(credential)
        expect(result, message).toContain(secondHeader)
        expect(redactSecrets(result), message).toBe(result)
      }
    })
  }

  test('draws its credential for no pairing of heads, words between them and value, and redacts the result to itself', () => {
    const failing = headersOnOneLine().filter(({ text, credential }) => {
      const once = redactSecrets(text)
      return redactSecrets(once) !== once || once.includes(credential) || redactedLine(text).includes(credential)
    })
    expect(failing.map(({ text }) => text), `${failing.length} of ${headersOnOneLine().length} pairings drawn wrongly`).toEqual([])
  })
})

type MarkedCase = { text: string; credential: string; markers: string }

const LONG_OPAQUE_TOKEN = `${OPAQUE_TOKEN}${OPAQUE_TOKEN}`

/** Credentials on the line after their scheme or key behind the markers pytest -vv, its short summary and diffs print, and YAML block scalars with node properties. */
const MARKED_CREDENTIALS: readonly MarkedCase[] = [
  { text: `E         +     'Authorization': 'Bearer '\nE         +     '${LONG_OPAQUE_TOKEN}',`, credential: LONG_OPAQUE_TOKEN, markers: 'E         +     \'' },
  { text: `  +     'Authorization': 'Bearer '\n  +     '${LONG_OPAQUE_TOKEN}',`, credential: LONG_OPAQUE_TOKEN, markers: '  +     \'' },
  { text: '+    \'Authorization\': \'Bearer \'\n+    \'hunter2secretXYZ\'', credential: 'hunter2secretXYZ', markers: '+    \'' },
  { text: '-  Authorization: Bearer\n-    hunter2secretXYZ', credential: 'hunter2secretXYZ', markers: '-    ' },
  { text: 'E       \'Authorization\': \'Bearer \'\nE       \'hunter2secretXYZ\'', credential: 'hunter2secretXYZ', markers: 'E       \'' },
  { text: 'password: !!str |\n  hunter2secret', credential: 'hunter2secret', markers: '  ' },
  { text: 'password: &pw |\n  hunter2secret', credential: 'hunter2secret', markers: '  ' },
  { text: 'password: !!binary |\n  aHVudGVyMnNlY3JldA==', credential: 'aHVudGVyMnNlY3JldA==', markers: '  ' },
]

describe('a credential behind the markers a printer puts before its line', () => {
  test('shows no part of the credential, keeps every other line as written, and keeps the markers before the mark', () => {
    for (const { text, credential, markers } of MARKED_CREDENTIALS) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      for (const part of fourCharacterParts(credential)) expect(result, message).not.toContain(part)
      const resultLines = result.split('\n')
      for (const [index, kept] of linesWithout(text, credential)) expect(resultLines[index], message).toBe(kept)
      const credentialLine = text.split('\n').findIndex(textLine => textLine.includes(credential))
      expect(resultLines[credentialLine]?.startsWith(`${markers}${R}`), message).toBe(true)
    }
  })
})

const NEXT_LINE_SECRET = 'hunter2secretXYZ'

/** A scheme word ending a line, then a credential assignment of its own on the next line, as configs and dumps write them. */
const ASSIGNMENTS_AFTER_A_SCHEME: ReadonlyArray<{ text: string; key: string }> = [
  { text: `token_type: "Bearer"\nrefresh_token: "${NEXT_LINE_SECRET}"`, key: 'refresh_token' },
  { text: `token_type: Bearer\nrefresh_token: ${NEXT_LINE_SECRET}`, key: 'refresh_token' },
  { text: `AUTH_SCHEME="Bearer"\nPASSWORD="${NEXT_LINE_SECRET}"`, key: 'PASSWORD' },
  { text: `AUTH_SCHEME=Bearer\nDB_PASSWORD=${NEXT_LINE_SECRET}`, key: 'DB_PASSWORD' },
  { text: `scheme: "ApiKey"\napi_key: "${NEXT_LINE_SECRET}"`, key: 'api_key' },
  { text: `auth: 'Bearer'\npassword: '${NEXT_LINE_SECRET}'`, key: 'password' },
  { text: `auth:\n  type: bearer\n  token: ${NEXT_LINE_SECRET}`, key: 'token' },
  { text: `auth:\n  type: "bearer"\n  token: "${NEXT_LINE_SECRET}"`, key: 'token' },
  { text: `Authorization: Bearer\nPASSWORD="${NEXT_LINE_SECRET}"`, key: 'PASSWORD' },
  { text: `Bearer\nPASSWORD=${NEXT_LINE_SECRET}`, key: 'PASSWORD=' },
]

const KEYS_AFTER_A_SCHEME_DRAWN: readonly Redacts[] = [
  ['token_type: Bearer\nrefresh_token: x', `token_type: ${R}\nrefresh_token: ${R}`],
  ['type: bearer\n  token: x', `type: bearer\n  token: ${R}`],
  ['AUTH_SCHEME=Bearer\nDB_PASSWORD=x', `AUTH_SCHEME=Bearer\nDB_PASSWORD=${R}`],
]

const KEY_ALONE_AFTER_A_SCHEME: Redacts = ['Bearer\npassword:\n  hunter2', `Bearer\npassword:\n  ${R}`]

describe('a credential assignment on the line after a scheme word', () => {
  test('keeps the next line\'s key and redacts its value, never taking the key for the credential', () => {
    for (const { text, key } of ASSIGNMENTS_AFTER_A_SCHEME) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      for (const part of fourCharacterParts(NEXT_LINE_SECRET)) expect(result, message).not.toContain(part)
      expect(result, message).toContain(key)
    }
  })

  test('draws the key on the line after a scheme word and redacts only its value', () => {
    expectEachRedacts(KEYS_AFTER_A_SCHEME_DRAWN)
  })

  test('takes a key alone on the line after a scheme for no credential, and carries its own value from the line below', () => {
    expectEachRedacts([KEY_ALONE_AFTER_A_SCHEME])
  })
})

/** Expects each text to redact to its pair, to show no four characters of its credential, and to redact its result to itself. */
function expectEachRedactsItsCredential(cases: readonly SplitCase[]): void {
  for (const { text, credential, redacted } of cases) {
    const message = JSON.stringify(text)
    const result = redactSecrets(text)
    for (const part of fourCharacterParts(credential)) expect(result, `${message} shows ${part}`).not.toContain(part)
    expect(result, message).toBe(redacted)
    expect(redactSecrets(result), message).toBe(result)
  }
}

/** A scheme or key above its value in a diff, the old value on a `-` line and the new one on a `+` line, difflib's `?` hint lines among them. */
const CREDENTIALS_SPLIT_IN_A_DIFF: readonly SplitCase[] = [
  {
    text: 'E               \'Authorization\': \'Bearer \'\nE         -     \'9f8e7d6c5b4a3f2e1d0cOPAQUy\',\nE         ?                              ^\nE         +     \'9f8e7d6c5b4a3f2e1d0cOPAQUE\',\nE         ?                              ^',
    credential: '9f8e7d6c5b4a3f2e1d0cOPAQU',
    redacted: `E               'Authorization': 'Bearer '\nE         -     '${R}',\nE         ?                              ^\nE         +     '${R}',\nE         ?                              ^`,
  },
  {
    text: `E         +     'Authorization': 'Bearer '\nE         ?                       ^\nE         +     '${OPAQUE_TOKEN}',`,
    credential: OPAQUE_TOKEN,
    redacted: `E         +     'Authorization': 'Bearer '\nE         ?                       ^\nE         +     '${R}',`,
  },
  { text: '   Authorization: Bearer\n-    oldhunter2secretXYZ\n+    hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `   Authorization: Bearer\n-    ${R}\n+    ${R}` },
  { text: '   password:\n-    oldhunter2secretXYZ\n+    hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `   password:\n-    ${R}\n+    ${R}` },
  { text: ' password:\n-    oldhunter2secretXYZ\n-  host: a\n+    hunter2secretXYZ\n+  host: b', credential: 'hunter2secretXYZ', redacted: ` password:\n-    ${R}\n-  host: a\n+    ${R}\n+  host: b` },
]

/** Lines after a diff's change and later items of a list below a credential heading, which hold no value of the key above them. */
const LINES_AFTER_A_REPLACED_VALUE: readonly Redacts[] = [
  ['   password:\n-    old1\n+    new1\n+    added line\n     context', `   password:\n-    ${R}\n+    ${R}\n+    added line\n     context`],
  ['   password:\n+    new1\n-    old1\n-    removed line\n     context', `   password:\n+    ${R}\n-    ${R}\n-    removed line\n     context`],
  ['Tokens:\n- rotate them weekly\n- never print them\nDone.', `Tokens:\n- ${R} them weekly\n- never print them\nDone.`],
]

/** The old and new values of each text of CREDENTIALS_ADDED_BEFORE_REMOVED_IN_A_DIFF. */
const REPLACED_CREDENTIAL_VALUES = ['Zq7v9hunter1XYZ', 'Zq7v9hunter2XYZ']

/**
 * A scheme, header or key above its new value on a `+` line and its old value on a `-` line below that, as difflib
 * prints a replacement shorter than the lines it replaces: pytest's full diff of two dicts' pprint lines among them.
 */
const CREDENTIALS_ADDED_BEFORE_REMOVED_IN_A_DIFF: readonly Redacts[] = [
  [
    'E               \'Authorization\': \'Bearer \'\nE         +     \'Zq7v9hunter2XYZ\'}\nE         -     \'Zq7v9hunter1XYZ\',\nE         -  \'X-Extra\': \'y\'}',
    `E               'Authorization': 'Bearer '\nE         +     '${R}'}\nE         -     '${R}',\nE         -  'X-Extra': 'y'}`,
  ],
  ['   password:\n+    Zq7v9hunter2XYZ\n-    Zq7v9hunter1XYZ\n-    other', `   password:\n+    ${R}\n-    ${R}\n-    other`],
  ['   Authorization: Bearer\n+    Zq7v9hunter2XYZ\n-    Zq7v9hunter1XYZ', `   Authorization: Bearer\n+    ${R}\n-    ${R}`],
  ['   Authorization:\n+    Bearer Zq7v9hunter2XYZ\n-    Bearer Zq7v9hunter1XYZ', `   Authorization:\n+    Bearer ${R}\n-    Bearer ${R}`],
]

describe('a credential split across lines in a diff', () => {
  test('shows neither the old value on the `-` line nor the new one on the `+` line, and keeps every other line, each `?` hint line included', () => {
    for (const { text, credential, redacted } of CREDENTIALS_SPLIT_IN_A_DIFF) {
      const resultLines = redactSecrets(text).split('\n')
      for (const [index, kept] of linesWithout(text, credential)) expect(resultLines[index], `${JSON.stringify(text)} line ${index}`).toBe(kept)
      expect(resultLines.join('\n'), JSON.stringify(text)).toBe(redacted)
    }
    expectEachRedactsItsCredential(CREDENTIALS_SPLIT_IN_A_DIFF)
  })

  test('shows neither the new value on a `+` line nor the old one on the `-` line below it, and keeps the key, the scheme and every other line', () => {
    for (const [text, redacted] of CREDENTIALS_ADDED_BEFORE_REMOVED_IN_A_DIFF) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      for (const value of REPLACED_CREDENTIAL_VALUES) expect(result, `${message} shows ${value}`).not.toContain(value)
      expect(result, message).toBe(redacted)
      expect(redactSecrets(result), message).toBe(result)
    }
  })

  test('takes no line after the change, nor a later item of a list, for the value', () => {
    expectEachRedacts(LINES_AFTER_A_REPLACED_VALUE)
  })
})

/** A credential key whose value is a YAML tag or anchor ending its line, then a plain scalar indented on the next line. */
const NODE_PROPERTIES_ENDING_A_KEY_LINE: readonly SplitCase[] = [
  { text: 'secret: !!str\n  hunter2Zq7v9XYZ', credential: 'hunter2Zq7v9XYZ', redacted: `secret: ${R}\n  ${R}` },
  { text: 'secret: &a\n  hunter2Zq7v9XYZ', credential: 'hunter2Zq7v9XYZ', redacted: `secret: ${R}\n  ${R}` },
  { text: 'db:\n  password: !vault\n    hunter2secretXYZ\n  host: localhost', credential: 'hunter2secretXYZ', redacted: `db:\n  password: ${R}\n    ${R}\n  host: localhost` },
  { text: 'password: &pw !!str\n  hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password: ${R} ${R}\n  ${R}` },
]

/** A tag, an anchor or a credential starting with `!` ending a key's line, above a line indented no deeper. */
const NODE_PROPERTIES_ABOVE_NO_INDENTED_LINE: readonly Redacts[] = [
  ['secret: !!str\nnext: value', `secret: ${R}\nnext: value`],
  ['login failed with password: !Qx7#a\nretrying in 5s', `login failed with password: ${R}\nretrying in 5s`],
]

describe('a YAML tag or anchor ending a credential key\'s line', () => {
  test('redacts the plain scalar indented on the next line, and the tag or anchor itself', () => {
    expectEachRedactsItsCredential(NODE_PROPERTIES_ENDING_A_KEY_LINE)
  })

  test('takes a line indented no deeper for no value', () => {
    expectEachRedacts(NODE_PROPERTIES_ABOVE_NO_INDENTED_LINE)
  })
})

/** A scheme, header, key or flag whose value a shell or Python line continuation leaves to the next line. */
const VALUES_AFTER_A_LINE_CONTINUATION: readonly SplitCase[] = [
  { text: 'curl -H "Authorization: Bearer \\\n  hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `curl -H "Authorization: Bearer \\\n  ${R}` },
  { text: 'Authorization: \\\n  Bearer hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `Authorization: \\\n  Bearer ${R}` },
  { text: 'export PASSWORD=\\\n  hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `export PASSWORD=\\\n  ${R}` },
  { text: 'password: \\\n  hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password: \\\n  ${R}` },
  { text: 'token = \\\n    "hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `token = \\\n    "${R}"` },
  { text: 'mysql --password \\\n  hunter2secretXYZ -h db', credential: 'hunter2secretXYZ', redacted: `mysql --password \\\n  ${R} -h db` },
  { text: 'curl -u \\\n  bob:hunter2secretXYZ https://host', credential: 'hunter2secretXYZ', redacted: `curl -u \\\n  ${R} https://host` },
  { text: 'password:\n  \\\n  hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n  \\\n  ${R}` },
]

/** Backslashes that continue no line: one after a value, and an escaped backslash ending a value. */
const BACKSLASHES_CONTINUING_NO_VALUE: readonly Redacts[] = [
  ['password: abc \\\n  next line', `password: ${R} \\\n  next line`],
  ['PASSWORD=\\\\\nnext line', `PASSWORD=${R}\nnext line`],
]

describe('a line continuation after a scheme, a header, a key or a flag', () => {
  test('is no value: it stays drawn and the value on the next line is redacted', () => {
    expectEachRedactsItsCredential(VALUES_AFTER_A_LINE_CONTINUATION)
  })

  test('leaves the next line as written when the value stood before it, and is a value when escaped', () => {
    expectEachRedacts(BACKSLASHES_CONTINUING_NO_VALUE)
  })
})

/** A quoted value its key's line opens and a later, deeper indented line closes. */
const QUOTED_VALUES_OVER_LINES: readonly SplitCase[] = [
  { text: 'password: "abc\n  hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `password: "${R}\n  ${R}"` },
  { text: 'password: \'hunter2\n  secretXYZ\' next', credential: 'secretXYZ', redacted: `password: '${R}\n  ${R}' next` },
  { text: 'db:\n  password: "abc\n    hunter2secretXYZ\n\n    hunter2secretXYZ"\n  host: localhost', credential: 'hunter2secretXYZ', redacted: `db:\n  password: "${R}\n    ${R}\n\n    ${R}"\n  host: localhost` },
  { text: '{"token": \\"abc\n    hunter2secretXYZ\\"}', credential: 'hunter2secretXYZ', redacted: `{"token": \\"${R}\n    ${R}\\"}` },
  { text: 'password: !!str "abc\n  hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `password: ${R} "${R}\n  ${R}"` },
  { text: 'password: "abc\n  def", token: |\n    hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password: "${R}\n  ${R}", token: |\n    ${R}` },
  { text: 'password: "abc\n  token: "hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `password: "${R}\n  token: "${R}"` },
]

/** A quote left open above a line indented no deeper, and quotes closed on their key's line. */
const QUOTES_LEAVING_NO_VALUE_BELOW: readonly Redacts[] = [
  ['password: "abc\nretrying in 5s"', `password: "${R}\nretrying in 5s"`],
  ['password: "abc"\n  next line', `password: "${R}"\n  next line`],
  ['description: "the token\n  is rotated weekly"', 'description: "the token\n  is rotated weekly"'],
]

/** A quote a credential key's line leaves open that no line below closes, the lines below it holding no part of any value. */
const QUOTES_NO_LINE_BELOW_CLOSES: ReadonlyArray<{ text: string; keptLines: readonly string[]; redacted: string }> = [
  {
    text: 'Error: invalid token=\'abc\n    at Object.<anonymous> (/repo/src/a.ts:1:1)\n    at Module._compile (node:internal/modules/cjs/loader:1)\nDone',
    keptLines: ['    at Object.<anonymous> (/repo/src/a.ts:1:1)', '    at Module._compile (node:internal/modules/cjs/loader:1)', 'Done'],
    redacted: `Error: invalid token='${R}\n    at Object.<anonymous> (/repo/src/a.ts:1:1)\n    at Module._compile (node:internal/modules/cjs/loader:1)\nDone`,
  },
  {
    text: 'E       AssertionError: assert {\'password\': \'hunt... == {}\nE         Left contains 1 more item:\nE         {\'password\': \'hunter2\'}',
    keptLines: ['E         Left contains 1 more item:', `E         {'password': '${R}'}`],
    redacted: `E       AssertionError: assert {'password': '${R}\nE         Left contains 1 more item:\nE         {'password': '${R}'}`,
  },
  {
    text: '{"evidence": "probe \'Bearer\\\\nPASSWORD=x\' keeps \'PASSWORD=\' with its value",\n  "reviewer": "correctness",\n  "id": "COR-1"\n}',
    keptLines: ['  "reviewer": "correctness",', '  "id": "COR-1"'],
    redacted: `{"evidence": "probe 'Bearer\\\\nPASSWORD=${R} keeps 'PASSWORD='${R}\n  "reviewer": "correctness",\n  "id": "COR-1"\n}`,
  },
  {
    text: ' FAIL  src/client.test.ts > logs in\nAssertionError: expected \'token=\\\'abc\' to equal \'x\'\n    at /repo/src/client.test.ts:12:5\n    at processTicksAndRejections (node:internal/process/task_queues:95:5)\n\nTest Files  1 failed (1)',
    keptLines: ['    at /repo/src/client.test.ts:12:5', '    at processTicksAndRejections (node:internal/process/task_queues:95:5)', 'Test Files  1 failed (1)'],
    redacted: ` FAIL  src/client.test.ts > logs in\nAssertionError: expected 'token=\\'${R}\n    at /repo/src/client.test.ts:12:5\n    at processTicksAndRejections (node:internal/process/task_queues:95:5)\n\nTest Files  1 failed (1)`,
  },
]

/** A quote a credential key's line leaves open above deeper lines that hold the same quote, each paired among the line's own quotes. */
const QUOTES_LINES_OF_PAIRED_QUOTES_LEAVE_OPEN: readonly Redacts[] = [
  [
    'E       AssertionError: assert {\'password\': \'hunt... == {}\nE         Left contains 1 more item:\nE         {\'user\': \'bob\'}',
    `E       AssertionError: assert {'password': '${R}\nE         Left contains 1 more item:\nE         {'user': 'bob'}`,
  ],
  [
    'Error: invalid token=\'abc\n    at Object.<anonymous> (/repo/src/a.ts:1:1)\n    at it (\'logs in\')\nDone',
    `Error: invalid token='${R}\n    at Object.<anonymous> (/repo/src/a.ts:1:1)\n    at it ('logs in')\nDone`,
  ],
  [
    'Error: invalid token=\'abc\n ❯ parse src/a.ts:3:9\n      1| export function parse(text: string) {\n      2|   if (!text) throw new Error(\'empty\')\nDone',
    `Error: invalid token='${R}\n ❯ parse src/a.ts:3:9\n      1| export function parse(text: string) {\n      2|   if (!text) throw new Error('empty')\nDone`,
  ],
  ['{"evidence": ["token=\'abc",\n    "it\'s done"]}', `{"evidence": ["token='${R}\n    "it's done"]}`],
]

/** A quote a credential key's line leaves open above deeper lines holding an apostrophe of its kind, which closes no quote. */
const APOSTROPHES_BELOW_A_QUOTE_NO_LINE_CLOSES: readonly Redacts[] = [
  ['password: \'abc\n  at it (src/it\'s.js:3)', `password: '${R}\n  at it (src/it's.js:3)`],
  [
    'Error: invalid token=\'abc\n    at don\'t (/repo/src/user\'s.ts:1:1)\n    at it (/repo/src/a.ts:2:1)\nDone',
    `Error: invalid token='${R}\n    at don't (/repo/src/user's.ts:1:1)\n    at it (/repo/src/a.ts:2:1)\nDone`,
  ],
  ['password: `abc\n  the user`s file', `password: \`${R}\n  the user\`s file`],
]

/** A quoted value its key's line opens and a later line closes, apostrophes of its kind on its lines closing none of them. */
const QUOTED_VALUES_HOLDING_APOSTROPHES_OVER_LINES: readonly SplitCase[] = [
  { text: 'password: \'abc\n  at it (src/it\'s.js:3)\n  hunter2secretXYZ\' next', credential: 'hunter2secretXYZ', redacted: `password: '${R}\n  ${R}\n  ${R}' next` },
  { text: 'password: \'abc\n  don\'t hunter2secretXYZ\' next', credential: 'hunter2secretXYZ', redacted: `password: '${R}\n  ${R}' next` },
  { text: 'password: \'it\'s\n  hunter2secretXYZ\' next', credential: 'hunter2secretXYZ', redacted: `password: '${R}\n  ${R}' next` },
  { text: 'password: \'it\'s hunter2secretXYZ\n  more\' next', credential: 'hunter2secretXYZ', redacted: `password: '${R}\n  ${R}' next` },
  { text: 'curl -u \'bob:it\'s hunter2secretXYZ\n  more\' next', credential: 'hunter2secretXYZ', redacted: `curl -u 'bob:${R}\n  ${R}' next` },
]

/** A quoted value its key's line opens and a later line closes, past lines whose quotes pair among themselves or a quote of another kind. */
const QUOTED_VALUES_PAST_OTHER_QUOTES: readonly SplitCase[] = [
  { text: 'password: \'abc\n  {\'user\': \'bob\'}\n  hunter2secretXYZ\' next', credential: 'hunter2secretXYZ', redacted: `password: '${R}\n  ${R}\n  ${R}' next` },
  { text: 'password: "abc\n  it\'s hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `password: "${R}\n  ${R}"` },
  { text: 'password: "abc\n  ("x")\n  "y"\n  hunter2secretXYZ" next', credential: 'hunter2secretXYZ', redacted: `password: "${R}\n  ${R}\n  ${R}\n  ${R}" next` },
]

describe('a quoted value its key\'s line leaves open', () => {
  test('is redacted on each deeper indented line through its closing quote, or up to the next key, which redacts its own value', () => {
    expectEachRedactsItsCredential(QUOTED_VALUES_OVER_LINES)
  })

  test('ends at a line indented no deeper, and a closed quote leaves the next line as written', () => {
    expectEachRedacts(QUOTES_LEAVING_NO_VALUE_BELOW)
  })

  test('leaves the lines below as written when none closes it before a line indented no deeper, a key of its own or the end', () => {
    for (const { text, keptLines, redacted } of QUOTES_NO_LINE_BELOW_CLOSES) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      for (const kept of keptLines) expect(result.split('\n'), message).toContain(kept)
      expect(result, message).toBe(redacted)
      expect(redactSecrets(result), message).toBe(result)
    }
  })

  test('takes no line whose quotes pair among themselves for the line closing it, and draws each such line as written', () => {
    for (const [text, redacted] of QUOTES_LINES_OF_PAIRED_QUOTES_LEAVE_OPEN) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      expect(result, message).toBe(redacted)
      expect(redactSecrets(result), message).toBe(result)
    }
  })

  test('runs past lines whose quotes pair among themselves to the line closing it, a quote of another kind on that line included', () => {
    expectEachRedactsItsCredential(QUOTED_VALUES_PAST_OTHER_QUOTES)
  })

  test('takes no apostrophe for the quote closing it, and draws the lines below as written when none closes it', () => {
    for (const [text, redacted] of APOSTROPHES_BELOW_A_QUOTE_NO_LINE_CLOSES) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      expect(result, message).toBe(redacted)
      expect(redactSecrets(result), message).toBe(result)
    }
  })

  test('is redacted through the line closing it, apostrophes on its lines and the rest of its key\'s line past one included', () => {
    expectEachRedactsItsCredential(QUOTED_VALUES_HOLDING_APOSTROPHES_OVER_LINES)
  })
})

/** A value on the line after its scheme or key, inside one line that JSON or repr writes with escaped line breaks. */
const VALUES_AFTER_AN_ESCAPED_LINE_BREAK: readonly SplitCase[] = [
  { text: '"password: |\\n  hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `"password: |\\n  ${R}` },
  { text: '\'Authorization: Bearer\\n  hunter2secretXYZ\'', credential: 'hunter2secretXYZ', redacted: `'Authorization: Bearer\\n  ${R}` },
  { text: '"password: |\\r\\n  hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `"password: |\\r\\n  ${R}` },
  { text: '"password: |\\\\n  hunter2secretXYZ"', credential: 'hunter2secretXYZ', redacted: `"password: |\\\\n  ${R}` },
  { text: '{"msg": "password:\\n  hunter2secretXYZ\\nnext: x"}', credential: 'hunter2secretXYZ', redacted: `{"msg": "password:\\n  ${R}\\nnext: x"}` },
  {
    text: '"-----BEGIN PRIVATE KEY-----\\nMIIEhunter2secretXYZ\\nMIIF\\n-----END PRIVATE KEY-----\\n"',
    credential: 'MIIEhunter2secretXYZ',
    redacted: `"-----BEGIN PRIVATE KEY-----\\n${R}\\n-----END PRIVATE KEY-----\\n"`,
  },
]

/** Escaped line breaks and paths holding `\n` around no secret. */
const ESCAPED_LINE_BREAKS_HOLDING_NO_SECRET = ['{"stdout":"PASS src/a.test.ts\\n  ✓ works (3 ms)\\nTests: 1 passed\\n"}', '{"msg":"starting\\n  step 1\\n  step 2"}', 'C:\\new\\node_modules\\token\\next']

describe('a line break JSON or repr escapes inside a line', () => {
  test('sets a value apart from its scheme or key as a line break does, its escape kept', () => {
    expectEachRedactsItsCredential(VALUES_AFTER_AN_ESCAPED_LINE_BREAK)
  })

  test('changes nothing around no secret', () => {
    expectEachDrawnAsWritten(ESCAPED_LINE_BREAKS_HOLDING_NO_SECRET)
  })
})

/** A block or quoted value on the lines below its key, one of them holding a line break JSON or repr escapes. */
const VALUE_LINES_HOLDING_AN_ESCAPED_LINE_BREAK: readonly SplitCase[] = [
  { text: 'password: |\n  hunter2\\nsecretXYZ\n  secretXYZ\nnext: x', credential: 'secretXYZ', redacted: `password: |\n  ${R}\\n${R}\n  ${R}\nnext: x` },
  { text: 'token: |\n  {"a": "x\\nsecretXYZ"}\n  more\nnext: x', credential: 'secretXYZ', redacted: `token: |\n  ${R}\\n${R}\n  ${R}\nnext: x` },
  { text: 'password: "abc\n  def\\nsecretXYZ"\nnext: x', credential: 'secretXYZ', redacted: `password: "${R}\n  ${R}\\n${R}"\nnext: x` },
]

/** A block scalar inside one line JSON or repr escapes, above lines indented deeper than the escaped line's key. */
const BLOCKS_WITHIN_AN_ESCAPED_LINE: readonly Redacts[] = [
  ['x "password: |\\n  hunter2"\n  y: 1\n  z: 2', `x "password: |\\n  ${R}\n  y: 1\n  z: 2`],
  ['  - x\\npassword: |\n    hunter2\n  - y', `  - x\\npassword: |\n    ${R}\n  - y`],
]

describe('a block or quoted value and a line break JSON or repr escapes', () => {
  test('reads each line below the key whole, the line break it escapes part of the value', () => {
    expectEachRedactsItsCredential(VALUE_LINES_HOLDING_AN_ESCAPED_LINE_BREAK)
  })

  test('ends a value inside one escaped line with that line, and measures a value below its key by its key\'s whole line', () => {
    expectEachRedacts(BLOCKS_WITHIN_AN_ESCAPED_LINE)
  })
})

/** Lines a carry takes the value of that end in a scheme, a key or a block scalar header of their own. */
const VALUE_LINES_ENDING_IN_A_HEADER: readonly SplitCase[] = [
  { text: 'password:\nx Authorization: Bearer\n  hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n${R} Authorization: Bearer\n  ${R}` },
  { text: 'password:\n  hunter1 token:\n  hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n  ${R} token:\n  ${R}` },
  { text: 'password:\n  hunter1 token: |\n    hunter2secretXYZ\n  host: x', credential: 'hunter2secretXYZ', redacted: `password:\n  ${R} token: |\n    ${R}\n  host: x` },
]

/** Markdown table rows whose cells end in a tagged value and `|`, and a scheme ending a value line above a header. */
const ROWS_AND_SCHEMES_ENDING_A_VALUE_LINE: readonly Redacts[] = [
  ['| db | password: !Qx7#a |\n| api | token: &Zq7v9 |\n| web | user: bob |', `| db | password: ${R} |\n| api | token: ${R} |\n| web | user: bob |`],
  ['password:\nx Authorization: Bearer\nAccept: */*', `password:\n${R} Authorization: ${R}\nAccept: */*`],
]

/** Lines a carry takes the value of that end in a scheme word no known scheme names, a YAML tag or an anchor. */
const VALUE_LINES_ENDING_IN_A_WORD_THEIR_READING_REDACTS: readonly SplitCase[] = [
  { text: 'password:\nx Authorization: Custom\n  hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n${R} Authorization: ${R}\n  ${R}` },
  { text: 'password:\n  hunter1 secret: !!str\n    hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n  ${R} secret: ${R}\n    ${R}` },
  { text: 'password:\n  hunter1 secret: &a\n    hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n  ${R} secret: ${R}\n    ${R}` },
]

/**
 * Lines a carry takes the value of whose value is a scheme word, a credential key or a credential flag ending the line,
 * as a value carried past a list item's number lands on the key line below it.
 */
const VALUES_ENDING_THEIR_LINE_AS_A_SCHEME_OR_A_KEY: readonly SplitCase[] = [
  { text: 'password:\nBearer\nabcdef0123456789SECRET', credential: 'abcdef0123456789SECRET', redacted: `password:\n${R}\n${R}` },
  { text: 'password:\nAPI_KEY=\nhunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n${R}\n${R}` },
  { text: 'password:\n1.\nAPI_KEY=\nhunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n${R}\n${R}\n${R}` },
  { text: '> password:\n  1. 1)\nBearer\nabcdef0123456789SECRET', credential: 'abcdef0123456789SECRET', redacted: `> password:\n  ${R} ${R}\n${R}\n${R}` },
  { text: 'password:\n--token\nhunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n-${R}\n${R}` },
]

/** A key of VALUE_LINES_ENDING_IN_A_WORD_THEIR_READING_REDACTS that stays drawn and spells part of the credential. */
const KEPT_KEY_SPELLING_PART_OF_THE_CREDENTIAL = 'secret:'

describe('a line a carry takes the value of', () => {
  test('is read as a key line too, so the scheme, key or block scalar header ending it carries to the line below', () => {
    expectEachRedactsItsCredential(VALUE_LINES_ENDING_IN_A_HEADER)
  })

  test('carries an unknown scheme word, a tag or an anchor ending it to the line below, though reading its value redacts that word', () => {
    for (const { text, credential, redacted } of VALUE_LINES_ENDING_IN_A_WORD_THEIR_READING_REDACTS) {
      const message = JSON.stringify(text)
      const result = redactSecrets(text)
      const drawnBesideTheKey = result.replaceAll(KEPT_KEY_SPELLING_PART_OF_THE_CREDENTIAL, '')
      for (const part of fourCharacterParts(credential)) expect(drawnBesideTheKey, `${message} shows ${part}`).not.toContain(part)
      expect(result.split('\n')[0], message).toBe('password:')
      expect(result, message).toBe(redacted)
      expect(redactSecrets(result), message).toBe(result)
    }
  })

  test('carries a scheme word, a credential key or a credential flag that is the value it takes, ending the line, to the line below', () => {
    expectEachRedactsItsCredential(VALUES_ENDING_THEIR_LINE_AS_A_SCHEME_OR_A_KEY)
  })

  test('leaves the next table row\'s cells, and a header after a scheme, as written, the same text when redacted again', () => {
    expectEachRedacts(ROWS_AND_SCHEMES_ENDING_A_VALUE_LINE)
    expectEachRedacts(ROWS_AND_SCHEMES_ENDING_A_VALUE_LINE.map(([, redacted]) => [redacted, redacted]))
  })
})

/** A YAML block scalar header alone on the line below its credential key, the block's lines indented deeper. */
const BLOCK_INDICATORS_BELOW_A_KEY: readonly SplitCase[] = [
  { text: 'password:\n  |\n    hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n  |\n    ${R}` },
  { text: 'secret:\n  >-\n    hunter2Zq7v9XYZ\n    hunter2Zq7v9XYZ\nnext: x', credential: 'hunter2Zq7v9XYZ', redacted: `secret:\n  >-\n    ${R}\n    ${R}\nnext: x` },
  { text: 'password:\n|+2\n  hunter2secretXYZ', credential: 'hunter2secretXYZ', redacted: `password:\n|+2\n  ${R}` },
  { text: 'password:\n  !!binary |\n    aHVudGVyMnNlY3JldFhZWg==', credential: 'aHVudGVyMnNlY3JldFhZWg==', redacted: `password:\n  !!binary |\n    ${R}` },
]

/** A block scalar header below a key naming no credential, and one whose block holds no line. */
const BLOCK_INDICATORS_HOLDING_NO_SECRET = ['notes:\n  |\n    the password field is required', 'password:\n  |\n  host: x']

/**
 * A block scalar header before a comment on the line below a credential key, which may be a Markdown table row or a
 * nested block quote whose heading holds the value: the comment's markers and its value redacted as a value line's are,
 * the header and the `#` drawn, and the block below still read as the value's.
 */
const BLOCK_SCALAR_HEADER_COMMENTS_BELOW_A_KEY: readonly Redacts[] = [
  ['password:\n| # hunter2SECRET', `password:\n| # ${R}`],
  ['password:\n| # | hunter2SECRET |', `password:\n| # | ${R} |`],
  ['password:\n> > # hunter2SECRET', `password:\n> > # ${R}`],
  ['**Password:**\n| # hunter2SECRET', `**Password:**\n| # ${R}`],
  ['API_KEY=\n> > # hunter2SECRET', `API_KEY=\n> > # ${R}`],
  ['curl --token\n| # abc123SECRET', `curl --token\n| # ${R}`],
  ['secret:\n  | # hunter2SECRET', `secret:\n  | # ${R}`],
  ['password:\n- | # hunter2SECRET', `password:\n- | # ${R}`],
  ['password:\n|- # hunter2SECRET', `password:\n|- # ${R}`],
  ['password:\n>2 # hunter2SECRET', `password:\n>2 # ${R}`],
  ['password:\n| #hunter2SECRET', `password:\n| ${R}`],
  ['password:\n|# hunter2SECRET', `password:\n|# ${R}`],
  ['E   password:\nE   | # hunter2SECRET', `E   password:\nE   | # ${R}`],
  ['password:\n| # 1. hunter2SECRET', `password:\n| # ${R} ${R}`],
  ['password:\n| # "hunter 2SECRET"', `password:\n| # "${R}"`],
  ['password:\n| # token: hunter2SECRET', `password:\n| # token: ${R}`],
  ['password:\n| # note\nhunter2SECRET', `password:\n| # ${R}\n${R}`],
  ['password:\n  | # the value below\n    hunter2SECRET', `password:\n  | # ${R} value below\n    ${R}`],
  ['password:\n1) >2 # hunter2SECRET', `password:\n${R} >2 # ${R}`],
  ['password:\n* |- # hunter2SECRET', `password:\n* |- # ${R}`],
]

/**
 * A block scalar header before a comment on its key's own line, a `|` after the comment closing a table cell: the `|`
 * may close the key's cell, the comment then the next cell's content, which is redacted. With no `|` after it, the
 * comment of a block scalar header stays drawn.
 */
const BLOCK_SCALAR_HEADER_COMMENTS_A_CELL_CLOSES: readonly Redacts[] = [
  ['password: | # hunter2SECRET |', `password: | ${R} |`],
  ['| password: | # hunter2SECRET |', `| password: | ${R} |`],
  ['password: | # set from the vault', 'password: | # set from the vault'],
]

/**
 * Lines of a block scalar that end in a key, as a Markdown list writes `- password:` below a block header: each line
 * redacted as the block's, and the first line outside the block redacted as that key's value, unless it names a key
 * of its own.
 */
const BLOCK_LINES_ENDING_IN_A_KEY: readonly Redacts[] = [
  ['token: |\n  password:\n123456', `token: |\n  ${R}\n${R}`],
  ['password:\n|\n- password:\n123456', `password:\n|\n- ${R}\n${R}`],
  ['token: |\n  password:\n\n123456', `token: |\n  ${R}\n\n${R}`],
  ['token: |\n  x\n  password:\n123456', `token: |\n  ${R}\n  ${R}\n${R}`],
  ['token: |\n  Authorization:\nhunter2pass', `token: |\n  ${R}\n${R}`],
  ['token: |\n  password:\nnext: x', `token: |\n  ${R}\nnext: x`],
  ['token: |\n  the password:\n  x\ndone', `token: |\n  ${R}\n  ${R}\ndone`],
]

describe('a block scalar header alone on the line below a credential key', () => {
  test('stays drawn and leaves the block\'s lines to be redacted', () => {
    expectEachRedactsItsCredential(BLOCK_INDICATORS_BELOW_A_KEY)
  })

  test('changes nothing below a key naming no credential, nor around a block holding no line', () => {
    expectEachDrawnAsWritten(BLOCK_INDICATORS_HOLDING_NO_SECRET)
  })

  test('redacts what a comment after it holds as the value a table row\'s or a nested block quote\'s heading may write, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(BLOCK_SCALAR_HEADER_COMMENTS_BELOW_A_KEY, read)
    for (const [text] of BLOCK_SCALAR_HEADER_COMMENTS_BELOW_A_KEY) expect(redactedLine(text), JSON.stringify(text)).not.toContain('SECRET')
  })

  test('on its key\'s line, redacts its comment as the next table cell\'s content when a `|` after it closes that cell, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, redactedLine, drawnRunFile]) expectEachRedacts(BLOCK_SCALAR_HEADER_COMMENTS_A_CELL_CLOSES, read)
  })

  test('reads a block line ending in a key as that key\'s line too, so the first line outside the block is its value, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(BLOCK_LINES_ENDING_IN_A_KEY, read)
    for (const [text] of BLOCK_LINES_ENDING_IN_A_KEY) expect(redactedLine(text), JSON.stringify(text)).not.toMatch(/123456|hunter2pass/)
  })

  test('redacts its own output to the same text', () => {
    const tables = [BLOCK_SCALAR_HEADER_COMMENTS_BELOW_A_KEY, BLOCK_SCALAR_HEADER_COMMENTS_A_CELL_CLOSES, BLOCK_LINES_ENDING_IN_A_KEY]
    for (const table of tables) for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(table.map(([, redacted]) => [redacted, redacted]), read)
  })
})

/** An input, the text redactSecrets redacts it to, and the row redactedLine redacts it to. */
type RedactsAsTextAndRow = readonly [text: string, redacted: string, row: string]

/** Each input redacts to its text and its row, and each of those redacts to itself, as a text and as a row. */
function expectEachRedactsAsTextAndRow(cases: readonly RedactsAsTextAndRow[]): void {
  for (const [text, redacted, row] of cases) {
    const message = JSON.stringify(text)
    expect(redactSecrets(text), message).toBe(redacted)
    expect(redactedLine(text), message).toBe(row)
    expect(redactSecrets(redacted), message).toBe(redacted)
    expect(redactSecrets(row), message).toBe(row)
    expect(redactedLine(row), message).toBe(row)
  }
}

/** Each text redacts to itself, as a text and as a row once its line breaks are joined. */
function expectEachDrawnAsWrittenAsTextAndRow(texts: readonly string[]): void {
  for (const text of texts) {
    expect(redactSecrets(text), JSON.stringify(text)).toBe(text)
    expect(redactedLine(text), JSON.stringify(text)).toBe(text.replace(/[\t\n]+/g, ' '))
  }
}

/** A credential a quote opens after a scheme word, behind an Authorization header's name or with none. */
const QUOTED_CREDENTIALS_AFTER_A_SCHEME: readonly RedactsAsTextAndRow[] = [
  ['Authorization: Bearer "abc123SECRETxyz"', `Authorization: Bearer "${R}"`, `Authorization: Bearer "${R}"`],
  ['Authorization: Token \'abc123SECRETxyz\'', `Authorization: Token '${R}'`, `Authorization: Token '${R}'`],
  ['Proxy-Authorization: Basic `dXNlcjpwYXNzSECRET`', `Proxy-Authorization: Basic \`${R}\``, `Proxy-Authorization: Basic \`${R}\``],
  ['Authorization: Custom "abcdef123456SECRET"', `Authorization: Custom "${R}"`, `Authorization: Custom "${R}"`],
  ['curl -H "Authorization: Bearer \'abc123SECRETxyz\'" https://host', `curl -H "Authorization: Bearer '${R}'" https://host`, `curl -H "Authorization: Bearer '${R}'" https://host`],
  ['{"headers": {"Authorization": "Bearer \\"abc123SECRETxyz\\""}}', `{"headers": {"Authorization": "Bearer \\"${R}\\""}}`, `{"headers": {"Authorization": "Bearer \\"${R}\\""}}`],
  ['Authorization:\nBearer "abc123SECRETxyz"', `Authorization:\nBearer "${R}"`, `Authorization: Bearer "${R}"`],
  ['retrying with Bearer "abc123SECRETxyz" after 401', `retrying with Bearer "${R}" after 401`, `retrying with Bearer "${R}" after 401`],
  ['sent ApiKey \'abc123SECRETxyz\' to the cluster', `sent ApiKey '${R}' to the cluster`, `sent ApiKey '${R}' to the cluster`],
]

/** Quoted words that are no credential: after an unknown scheme word, reading as prose, or after a scheme no shape names alone. */
const QUOTED_WORDS_AFTER_NO_SCHEME = ['Authorization: Custom "see the docs"', 'the "Bearer" scheme and Token "abc" here', 'Merge authorization: when "this" run ends']

describe('a quoted credential after a scheme word', () => {
  test('is redacted inside its quotes, the scheme and the quotes kept, in redactSecrets and redactedLine, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(QUOTED_CREDENTIALS_AFTER_A_SCHEME)
  })

  test('leaves a quoted word as written where no scheme reads it as a credential', () => {
    expectEachDrawnAsWrittenAsTextAndRow(QUOTED_WORDS_AFTER_NO_SCHEME)
  })
})

/** Markdown table rows whose credential key's value stands in the next cell. */
const CREDENTIALS_IN_THE_NEXT_TABLE_CELL: readonly RedactsAsTextAndRow[] = [
  ['| password: | !Qx7#aSECRET |', `| password: | ${R} |`, `| password: | ${R} |`],
  ['| db | password: | !Qx7#aSECRET | x |', `| db | password: | ${R} | x |`, `| db | password: | ${R} | x |`],
  ['| token= | two words SECRET |', `| token= | ${R} |`, `| token= | ${R} |`],
  ['| password: | a\\|bSECRET | c |', `| password: | ${R} | c |`, `| password: | ${R} | c |`],
  ['| password: | a token:b| SECRET |', `| password: | ${R} |`, `| password: | ${R} |`],
  [
    '| key | value |\n| --- | --- |\n| api_key: | sk-SECRET123 |\n| user | bob |',
    `| key | value |\n| --- | --- |\n| api_key: | ${R} |\n| user | bob |`,
    `| key | value | | --- | --- | | api_key: | ${R} | | user | bob |`,
  ],
  ['| password: | SECRET', `| password: ${R} ${R}`, `| password: ${R} ${R}`],
]

/** Markdown tables naming no credential key, and a credential key whose next cell is empty. */
const TABLES_HOLDING_NO_CREDENTIAL = ['| user | bob |', '| name | value |\n| --- | --- |\n| host | db.example.com |', '| password: | |']

/** Table rows whose cell holds a credential flag alone, its value in the next cell. */
const CREDENTIALS_AFTER_A_FLAG_CELL: readonly RedactsAsTextAndRow[] = [
  ['| --token | abc123SECRET |', `| --token | ${R} |`, `| --token | ${R} |`],
  ['| db | --api-key | two words SECRET | x |', `| db | --api-key | ${R} | x |`, `| db | --api-key | ${R} | x |`],
  ['|--password | hunter2SECRET|', `|--password | ${R}|`, `|--password | ${R}|`],
]

/** Box-drawn table rows whose credential key, or credential flag, ends its cell. */
const CREDENTIALS_IN_A_BOX_DRAWN_TABLE: readonly RedactsAsTextAndRow[] = [
  ['│ password: │ hunter2SECRET │', `│ password: │ ${R} │`, `│ password: │ ${R} │`],
  ['┃ token= ┃ two words SECRET ┃ x ┃', `┃ token= ┃ ${R} ┃ x ┃`, `┃ token= ┃ ${R} ┃ x ┃`],
  ['║ --token ║ abc123SECRET ║', `║ --token ║ ${R} ║`, `║ --token ║ ${R} ║`],
  ['┌──────────┬────────┐\n│ api_key: │ SECRET │\n└──────────┴────────┘', `┌──────────┬────────┐\n│ api_key: │ ${R} │\n└──────────┴────────┘`, `┌──────────┬────────┐ │ api_key: │ ${R} │ └──────────┴────────┘`],
]

/**
 * Table rows whose credential flag cell starts inside a value a line above leaves open: a quoted value's continuation,
 * which ends before the delimiter opening the flag's cell, and an Authorization value below its header, which starts
 * after the row's opening `|`.
 */
const FLAG_CELLS_INSIDE_A_VALUE_ABOVE: readonly Redacts[] = [
  ['password: "abc\n  | --token | hunter2SECRET | x"', `password: "${R}\n  | --token | ${R} | x"`],
  ['password="abc \n  x | --api-key | hunter2SECRET | "', `password="${R} \n  ${R} | --api-key | ${R} | "`],
  ['password: \'abc\n  | db | --token | hunter2SECRET | \'', `password: '${R}\n  ${R} | --token | ${R} | '`],
  ['"password": "abc\n  ║ --token ║ hunter2SECRET ║ "', `"password": "${R}\n  ║ --token ║ ${R} ║ "`],
  ['Authorization:\n| --token | hunter2SECRET |', `Authorization:\n| --token | ${R} |`],
  ['Proxy-Authorization: \n  > | --api-key | hunter2SECRET | x |', `Proxy-Authorization: \n  > | --api-key | ${R} | x |`],
]

/** A pipe after a credential flag that its cell does not hold alone, as a shell pipeline writes it: the pipe is the flag's value. */
const PIPES_AFTER_A_FLAG: readonly Redacts[] = [
  ['cmd --token | grep x', `cmd --token ${R} grep x`],
  ['| x --token | abc |', `| x --token ${R} abc |`],
]

describe('a Markdown table row whose credential key ends its cell', () => {
  test('redacts what the next cell holds and keeps the pipes, in redactSecrets and redactedLine, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(CREDENTIALS_IN_THE_NEXT_TABLE_CELL)
  })

  test('leaves a table naming no credential key, and an empty cell, as written', () => {
    expectEachDrawnAsWrittenAsTextAndRow(TABLES_HOLDING_NO_CREDENTIAL)
  })

  test('takes a credential flag its cell holds alone for a key ending that cell, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(CREDENTIALS_AFTER_A_FLAG_CELL)
  })

  test('reads a box-drawn table\'s vertical lines as cell delimiters, the same text when redacted again', () => {
    expectEachRedactsAsTextAndRow(CREDENTIALS_IN_A_BOX_DRAWN_TABLE)
  })

  test('takes no pipe after a credential flag that its cell does not hold alone for a cell delimiter', () => {
    expectEachRedacts(PIPES_AFTER_A_FLAG)
  })

  test('reads a credential flag cell inside a value a line above leaves open, in every reader, its row drawing no secret', () => {
    expectEachReadAsPinned(FLAG_CELLS_INSIDE_A_VALUE_ABOVE, LINE_KEEPING_READERS)
    expectEachRowDrawsNoSecret(FLAG_CELLS_INSIDE_A_VALUE_ABOVE.map(([text]) => text))
    for (const [, redacted] of FLAG_CELLS_INSIDE_A_VALUE_ABOVE) expect(redactSecrets(redacted), JSON.stringify(redacted)).toBe(redacted)
  })
})

/** Credential flags quoted as elements of a list, each before the element that is its value. */
const CREDENTIALS_IN_AN_ARGUMENT_LIST: readonly Redacts[] = [
  ['[\'--token\', \'abc123SECRET\']', `['--token', '${R}']`],
  ['["--password", "x y SECRET"]', `["--password", "${R}"]`],
  ['Command \'[\'curl\', \'--token\', \'abc123SECRET\']\' returned non-zero exit status 1.', `Command '['curl', '--token', '${R}']' returned non-zero exit status 1.`],
  ['{"args": ["--api-key","abc123SECRET","-v"]}', `{"args": ["--api-key","${R}","-v"]}`],
  ['"[\\"--token\\", \\"abc123SECRET\\"]"', `"[\\"--token\\", \\"${R}\\"]"`],
  ['(\'--db-password\',\t"abc123SECRET")', `('--db-password',\t"${R}")`],
  ['[\'--token\' , \'abc123SECRET\']', `['--token' , '${R}']`],
]

/**
 * Lists whose quoted credential flag stands before a flag or before no quoted element, and lists holding a flag naming
 * a file, a `--no-` flag or no credential flag.
 */
const ARGUMENT_LISTS_HOLDING_NO_CREDENTIAL = [
  '[\'--token\', \'--verbose\']',
  '[\'--token\', \'-x\']',
  '[\'--token\', None]',
  '[\'--token-file\', \'x\']',
  '[\'--no-token\', \'x\']',
  '(\'--reporter\', \'dot\')',
]

describe('a credential flag quoted as an element of a list', () => {
  test('redacts the element after it and keeps the quotes, in redactSecrets and redactedLine, the same text when redacted again', () => {
    expectEachRedacts(CREDENTIALS_IN_AN_ARGUMENT_LIST)
    expectEachRedacts(CREDENTIALS_IN_AN_ARGUMENT_LIST.map(([text, redacted]) => [text, redacted.replace(/\t/g, ' ')]), redactedLine)
    expectEachRedacts(CREDENTIALS_IN_AN_ARGUMENT_LIST.map(([, redacted]) => [redacted, redacted]))
  })

  test('leaves a list as written whose element after the flag is a flag or no quoted element, or that names no credential flag', () => {
    expectEachDrawnAsWritten(ARGUMENT_LISTS_HOLDING_NO_CREDENTIAL)
  })
})

/** Text after a private key's END marker, on the END marker's line, that leaves a credential to the line below, and keys written with no line break between them. */
const CREDENTIALS_AFTER_A_PRIVATE_KEY_END: readonly RedactsAsTextAndRow[] = [
  [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEoneSECRET\n-----END RSA PRIVATE KEY----- Authorization: Bearer\nabcdef123456SECRET',
    `-----BEGIN RSA PRIVATE KEY-----\n${R}\n-----END RSA PRIVATE KEY----- Authorization: Bearer\n${R}`,
    `-----BEGIN RSA PRIVATE KEY-----${R}-----END RSA PRIVATE KEY----- Authorization: Bearer ${R}`,
  ],
  [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEoneSECRET\n-----END RSA PRIVATE KEY----- password:\nhunter2SECRET',
    `-----BEGIN RSA PRIVATE KEY-----\n${R}\n-----END RSA PRIVATE KEY----- password:\n${R}`,
    `-----BEGIN RSA PRIVATE KEY-----${R}-----END RSA PRIVATE KEY----- password: ${R}`,
  ],
  [
    '-----BEGIN PRIVATE KEY-----MIIEoneSECRET-----END PRIVATE KEY----- token:\nhunter2SECRET',
    `-----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----- token:\n${R}`,
    `-----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----- token: ${R}`,
  ],
  [
    '-----END PRIVATE KEY----- Authorization: Bearer\nabcdef123456SECRET',
    `-----END PRIVATE KEY----- Authorization: Bearer\n${R}`,
    `-----END PRIVATE KEY----- Authorization: Bearer ${R}`,
  ],
  [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEoneSECRET\n-----END RSA PRIVATE KEY----------BEGIN RSA PRIVATE KEY-----\nMIIEtwoSECRET\n-----END RSA PRIVATE KEY-----',
    `-----BEGIN RSA PRIVATE KEY-----\n${R}\n-----END RSA PRIVATE KEY----------BEGIN RSA PRIVATE KEY-----\n${R}\n-----END RSA PRIVATE KEY-----`,
    `-----BEGIN RSA PRIVATE KEY-----${R}-----END RSA PRIVATE KEY----------BEGIN RSA PRIVATE KEY-----${R}-----END RSA PRIVATE KEY-----`,
  ],
  [
    '-----BEGIN PRIVATE KEY-----MIIEoneSECRET-----END PRIVATE KEY----------BEGIN PRIVATE KEY-----MIIEtwoSECRET-----END PRIVATE KEY-----',
    `-----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----------BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY-----`,
    `-----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----------BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY-----`,
  ],
  [
    '-----BEGIN PRIVATE KEY-----MIIEoneSECRET-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----\nMIIEtwoSECRET\n-----END PRIVATE KEY-----',
    `-----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`,
    `-----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY-----`,
  ],
]

/** Ordinary words after a private key's END marker. */
const WORDS_AFTER_A_PRIVATE_KEY_END: readonly RedactsAsTextAndRow[] = [
  [
    '-----BEGIN PRIVATE KEY-----\nMIIEoneSECRET\n-----END PRIVATE KEY----- done\nnext line',
    `-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY----- done\nnext line`,
    `-----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----- done next line`,
  ],
]

describe('a private key\'s END marker', () => {
  test('leaves what follows it on its line read as any line is, a scheme, a key or another key\'s BEGIN marker included, in redactSecrets and redactedLine', () => {
    expectEachRedactsAsTextAndRow(CREDENTIALS_AFTER_A_PRIVATE_KEY_END)
  })

  test('draws ordinary words after it and the lines below as written', () => {
    expectEachRedactsAsTextAndRow(WORDS_AFTER_A_PRIVATE_KEY_END)
    expectEachDrawnAsWrittenAsTextAndRow(['-----END PRIVATE KEY----- and more words', '-----END PRIVATE KEY----- done\nnext line'])
  })
})

/**
 * Private keys below a credential key's block scalar header: on the line right below it, the first dash of the BEGIN
 * marker read as no diff marker, after a tag then redacted as the value it may be, or past a line break JSON escapes;
 * and inside the block, the body and END lines below the BEGIN line not indented.
 */
const PRIVATE_KEYS_BELOW_A_BLOCK_HEADER: readonly Redacts[] = [
  ['token: |\n-----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `token: |\n-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  [
    'token: |\n-----BEGIN RSA PRIVATE KEY-----\nMIIEbodySECRET\nMIIEmoreSECRET\n-----END RSA PRIVATE KEY-----\ndone',
    `token: |\n-----BEGIN RSA PRIVATE KEY-----\n${R}\n-----END RSA PRIVATE KEY-----\ndone`,
  ],
  ['api_key: >-\n-----begin private key-----\nMIIEbodySECRET\n-----end private key-----', `api_key: >-\n-----begin private key-----\n${R}\n-----end private key-----`],
  [
    'secret: !!binary |\n-----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----',
    `secret: ${R} |\n-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`,
  ],
  [
    '"password: |\\n-----BEGIN PRIVATE KEY-----\\nMIIEbodySECRET\\n-----END PRIVATE KEY-----"',
    `"password: |\\n-----BEGIN PRIVATE KEY-----\\n${R}\\n-----END PRIVATE KEY-----"`,
  ],
  ['token: |\n  -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----\nnext: x', `token: |\n  ${R}\n${R}\n${R}\nnext: x`],
  ['token: |\n- -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `token: |\n- ${R}\n${R}\n${R}`],
]

/** A block scalar header behind pytest's markers above a private key, whose END line is drawn from its marker on. */
const PRIVATE_KEY_BELOW_A_MARKED_BLOCK_HEADER: Redacts = [
  'E   password: |\nE   -----BEGIN PRIVATE KEY-----\nE   MIIEbodySECRET\nE   -----END PRIVATE KEY-----',
  `E   password: |\nE   -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`,
]

/** Values carried onto a line that a private key's BEGIN marker ends: below a key, a scheme or a header, and in a diff. */
const VALUES_BEFORE_A_PRIVATE_KEY: readonly Redacts[] = [
  ['password:\nhunter2SECRET -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `password:\n${R} -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  ['password:\nhunter2SECRET-----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `password:\n${R}-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  ['password:\n"hunter2SECRET -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `password:\n"${R} -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  ['password: \\\nhunter2SECRET -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `password: \\\n${R} -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  [
    'Authorization: Bearer\nabcdef123456SECRET -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----',
    `Authorization: Bearer\n${R} -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`,
  ],
  [
    'Authorization:\nBearer abcdef123456SECRET -----BEGIN PRIVATE KEY-----MIIEbodySECRET-----END PRIVATE KEY----- done',
    `Authorization:\nBearer ${R} -----BEGIN PRIVATE KEY-----${R}-----END PRIVATE KEY----- done`,
  ],
  [
    '   password:\n-    hunter2SECRET -----BEGIN PRIVATE KEY-----\n-MIIEbodySECRET\n------END PRIVATE KEY-----',
    `   password:\n-    ${R} -----BEGIN PRIVATE KEY-----\n${R}\n------END PRIVATE KEY-----`,
  ],
]

/** Lines a value is expected on whose BEGIN marker stands first, or after a key of their own. */
const PRIVATE_KEYS_AFTER_NO_CARRIED_VALUE: readonly Redacts[] = [
  ['password:\n-----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `password:\n-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  ['password:\ntoken: x -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `password:\ntoken: ${R} -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
]

/**
 * A value one side of a diff holds before a private key's BEGIN marker, and its counterpart on the first line of the
 * other side after the END line, the `-` side first or the `+` side.
 */
const DIFF_VALUES_AROUND_A_PRIVATE_KEY: readonly Redacts[] = [
  [
    'password:\n- oldSECRET -----BEGIN PRIVATE KEY-----\n-MIIEbodySECRET\n------END PRIVATE KEY-----\n+ newSECRET',
    `password:\n- ${R} -----BEGIN PRIVATE KEY-----\n${R}\n------END PRIVATE KEY-----\n+ ${R}`,
  ],
  [
    'password:\n+ newSECRET -----BEGIN PRIVATE KEY-----\n+MIIEbodySECRET\n+-----END PRIVATE KEY-----\n- oldSECRET',
    `password:\n+ ${R} -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----\n- ${R}`,
  ],
]

/**
 * Diff lines whose `-` before a key, `+` before a private key's BEGIN marker, or `-` before a BEGIN or END marker of
 * five dashes, as a diff prints a removed one, is a diff marker: below a block scalar header, each removed line of the
 * key stays inside the block, and the added line after it too.
 */
const DIFF_LINES_BEFORE_A_KEY_OR_A_PRIVATE_KEY: readonly Redacts[] = [
  ['- password: hunter2SECRET', `- password: ${R}`],
  ['+-----BEGIN PRIVATE KEY-----\n+MIIEbodySECRET\n+-----END PRIVATE KEY-----', `+-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  ['------BEGIN PRIVATE KEY-----\n-MIIEbodySECRET\n------END PRIVATE KEY-----', `------BEGIN PRIVATE KEY-----\n${R}\n------END PRIVATE KEY-----`],
  ['token: |\n------BEGIN PRIVATE KEY-----\n-MIIEbodySECRET\n------END PRIVATE KEY-----\n+ newSECRET', `token: |\n-${R}\n-${R}\n-${R}\n+ ${R}`],
  ['token: |\n+-----BEGIN PRIVATE KEY-----\n+MIIEbodySECRET\n+-----END PRIVATE KEY-----\n- oldSECRET', `token: |\n+${R}\n+${R}\n+${R}\n- ${R}`],
]

/**
 * END lines at the indentation of a block scalar's or a quoted value's key, as the first line of an empty block, below
 * the block's lines or inside the quote: their first dash may be the `-` a diff prints before a removed line, which
 * puts them inside the value, so each is drawn as one mark, its END marker and the words after it too.
 */
const END_LINES_AT_THEIR_KEYS_INDENTATION: readonly Redacts[] = [
  ['token: |\n-----END PRIVATE KEY----- hunter2SECRET', `token: |\n${R}`],
  ['password: |\n-----END RSA PRIVATE KEY----- hunter2SECRET', `password: |\n${R}`],
  ['token: >\n-----END PRIVATE KEY----- hunter2SECRET', `token: >\n${R}`],
  ['secret: |-\n-----END EC PRIVATE KEY----- hunter2SECRET', `secret: |-\n${R}`],
  ['token: |\n-----END PRIVATE KEY----- hunter2SECRET more', `token: |\n${R}`],
  ['  token: |\n  -----END PRIVATE KEY----- hunter2SECRET', `  token: |\n  ${R}`],
  ['token: |\n  x\n-----END PRIVATE KEY----- hunter2SECRET', `token: |\n  ${R}\n${R}`],
  ['secret: !!binary |\n-----END PRIVATE KEY----- hunter2SECRET', `secret: ${R} |\n${R}`],
  ['password: "abc\n-----END PRIVATE KEY----- hunter2SECRET"', `password: "${R}\n${R}"`],
  ['password: "abc\n  x\n-----END PRIVATE KEY----- hunter2SECRET"', `password: "${R}\n  ${R}\n${R}"`],
]

/**
 * Private key lines whose first dash may also be the `-` a diff prints before a removed line: an END line holding a
 * carried value on a diff's removed side, whose counterpart the first added line holds; and a key opened below a block
 * scalar header, which that dash would indent into the block, the words after its END marker and the block's lines
 * after it redacted as the block's, a key the line opens and closes drawn as one of the block's lines.
 */
const PRIVATE_KEY_LINES_A_DIFFS_DASH_MAY_LEAD: readonly Redacts[] = [
  ['E   password:\n-----END PRIVATE KEY----- x\n+ hunter2SECRET |', `E   password:\n${R} PRIVATE KEY----- x\n+ ${R} |`],
  ['Bearer\n-----END PRIVATE KEY-----\n+ hunter2SECRET', `Bearer\n${R} PRIVATE KEY-----\n+ ${R}`],
  [
    'password:\n-----END PRIVATE KEY-----\n------END PRIVATE KEY-----\n-----END PRIVATE KEY-----\n+ hunter2SECRET',
    `password:\n${R} PRIVATE KEY-----\n------END PRIVATE KEY-----\n-----END PRIVATE KEY-----\n+ ${R}`,
  ],
  [
    'secret: !!binary |\n\n-----BEGIN PRIVATE KEY----- MIIEbodySECRET\n-----END PRIVATE KEY----- hunter2SECRET',
    `secret: ${R} |\n\n-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY----- ${R}`,
  ],
  [
    'secret: >-\n> x\n-----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY----- hunter2SECRET\n  - hunter2SECRET',
    `secret: >-\n> ${R}\n-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY----- ${R}\n  - ${R}`,
  ],
  [
    'token: |\n-----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----\n  hunter2SECRET',
    `token: |\n-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----\n  ${R}`,
  ],
  ['token: |\n-----BEGIN PRIVATE KEY-----MIIEbodySECRET-----END PRIVATE KEY----- hunter2SECRET', `token: |\n${R}`],
]

describe('a private key below a block scalar header or a carried value', () => {
  test('opens below a block scalar header, the first dash of its BEGIN marker no diff marker, in redactSecrets and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) {
      expectEachRedacts(PRIVATE_KEYS_BELOW_A_BLOCK_HEADER, read)
      expectEachRedacts([PRIVATE_KEY_BELOW_A_MARKED_BLOCK_HEADER], read)
    }
  })

  test('ends a value carried onto its BEGIN line at the marker, the value still redacted, in redactSecrets and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(VALUES_BEFORE_A_PRIVATE_KEY, read)
  })

  test('draws neither its body nor a value carried onto its BEGIN line as a row', () => {
    for (const [text] of [...PRIVATE_KEYS_BELOW_A_BLOCK_HEADER, PRIVATE_KEY_BELOW_A_MARKED_BLOCK_HEADER, ...VALUES_BEFORE_A_PRIVATE_KEY]) {
      expect(redactedLine(text), JSON.stringify(text)).not.toContain('SECRET')
    }
  })

  test('opens from its BEGIN marker when no value, or a key of the line\'s own, stands before it', () => {
    expectEachRedacts(PRIVATE_KEYS_AFTER_NO_CARRIED_VALUE)
  })

  test('leaves a diff\'s `-` before a key, and its `-` or `+` before a BEGIN or END line a diff removed or added, read as diff markers, in redactSecrets and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(DIFF_LINES_BEFORE_A_KEY_OR_A_PRIVATE_KEY, read)
  })

  test('leaves the counterpart of a diff value before its BEGIN marker to the other side after its END line, in every reading', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(DIFF_VALUES_AROUND_A_PRIVATE_KEY, read)
    for (const [text] of DIFF_VALUES_AROUND_A_PRIVATE_KEY) expect(redactedLine(text), JSON.stringify(text)).not.toContain('SECRET')
    expectEachRedacts([['password:\n- oldSECRET\n+ newSECRET', `password:\n- ${R}\n+ ${R}`]])
  })

  test('reads an END line at its key\'s indentation as inside the block or quoted value a diff\'s `-` would indent it into, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(END_LINES_AT_THEIR_KEYS_INDENTATION, read)
    for (const [text] of END_LINES_AT_THEIR_KEYS_INDENTATION) expect(redactedLine(text), JSON.stringify(text)).not.toContain('SECRET')
  })

  test('reads a private key line as a diff\'s removed line, and as inside the block a diff\'s `-` would indent it into, as well as by its marker, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(PRIVATE_KEY_LINES_A_DIFFS_DASH_MAY_LEAD, read)
    for (const [text] of PRIVATE_KEY_LINES_A_DIFFS_DASH_MAY_LEAD) expect(redactedLine(text), JSON.stringify(text)).not.toContain('SECRET')
  })

  test('redacts its own output to the same text', () => {
    const tables = [
      PRIVATE_KEYS_BELOW_A_BLOCK_HEADER, [PRIVATE_KEY_BELOW_A_MARKED_BLOCK_HEADER], VALUES_BEFORE_A_PRIVATE_KEY, PRIVATE_KEYS_AFTER_NO_CARRIED_VALUE,
      DIFF_LINES_BEFORE_A_KEY_OR_A_PRIVATE_KEY, DIFF_VALUES_AROUND_A_PRIVATE_KEY, END_LINES_AT_THEIR_KEYS_INDENTATION, PRIVATE_KEY_LINES_A_DIFFS_DASH_MAY_LEAD,
    ]
    for (const table of tables) expectEachRedacts(table.map(([, redacted]) => [redacted, redacted]))
  })
})

/**
 * A credential flag ending its line, its value the first word of the next line, as a check log's tail keeps it:
 * redactSecrets carries the flag to that word. redactedLine joins a field's lines into one row and so finds the
 * value on the row; a field cut to a single line before it is redacted shows no next line to read.
 */
const FLAGS_ENDING_A_LINE: readonly RedactsAsTextAndRow[] = [
  ['curl --token\nabcSECRET123', `curl --token\n${R}`, `curl --token ${R}`],
  ['curl --password\nhunter2SECRET -X POST', `curl --password\n${R} -X POST`, `curl --password ${R} -X POST`],
  ['mysql --db-password  \n  hunter2SECRET', `mysql --db-password  \n  ${R}`, `mysql --db-password     ${R}`],
  ['password:\nx token: --token\nhunter2SECRET', `password:\n${R} token: ${R}\n${R}`, `password: ${R} token: ${R} ${R}`],
]

/** Flags ending a line that name no credential or name a file holding one, and short flags that name none. */
const FLAGS_ENDING_A_LINE_DRAWN = ['curl --token-file\npath/to/file', 'npx vitest --reporter\ndot', 'set -u\necho hi', 'mysql -p\n8080']

/**
 * Check-log lines below a `-u` or `-U` flag ending its line, whose `name:value` reads as no `user:password`: a short
 * flag ending a line carries nothing to the next, so redactSecrets keeps the line below as written.
 */
const LINES_BELOW_A_SHORT_FLAG = ['git add -u\nsrc/a.ts:12:3 - error TS2322', 'pip install -U\nrequests:2.0']

/** Credential flags ending a line, or continued past it, whose next line starts with a flag of its own, a diff marker's `-` glued to it or not. */
const FLAGS_ENDING_A_LINE_ABOVE_A_FLAG = [
  'curl --token\n--verbose',
  'curl --token\n-x',
  'curl --token\n  -X POST',
  'curl --token\n+ --verbose',
  'mysql --password \\\n  -u root',
  'cmd --password\n-u root',
]

/** `--no-` flags ending a line, which carry nothing to the next. */
const NO_FLAGS_ENDING_A_LINE = ['--no-token\nnext', 'run --no-token\n  next', 'deploy --no-api-key \\\n  next']

/** A credential flag alone on its line above its description indented deeper, as help text prints it. */
const FLAGS_IN_HELP_LAYOUT = [
  '  --token\n      The API token to use',
  'Options:\n  --api-key  \n        Key for the service\n  --verbose',
  '--password\n    Read from the PASSWORD variable',
  '  --token\n\n      The API token to use',
]

/**
 * Credential flags ending a line whose value the next line holds though it may look like help text: a flag at the
 * same indentation as its value, a flag after more text on its line or after a list item's dash, and a flag a line
 * continuation ends, whose value a deeper line holds.
 */
const FLAGS_ENDING_A_LINE_OUTSIDE_HELP_LAYOUT: readonly Redacts[] = [
  ['  --token\n  abc123SECRET', `  --token\n  ${R}`],
  ['run: mycmd --token\n        abc123SECRET', `run: mycmd --token\n        ${R}`],
  ['args:\n  - --token\n  - abc123SECRET', `args:\n  - --token\n  - ${R}`],
  ['  --token \\\n      abc123SECRET', `  --token \\\n      ${R}`],
  ['E   --token\nE         abc123SECRET', `E   --token\nE         ${R}`],
]

/** User flags a line continuation ends above a URL or a path, which carry nothing to the next line. */
const USER_FLAGS_CONTINUED_ABOVE_A_URL_OR_PATH = ['pip install -U \\\n  https://x/y.whl', 'git add -u \\\n  src/a.ts:12:3', 'curl --user \\\n  "https://host/x"']

describe('a credential flag ending its line', () => {
  test('redacts the first word of the next line, in redactSecrets and redactedLine', () => {
    expectEachRedactsAsTextAndRow(FLAGS_ENDING_A_LINE)
  })

  test('leaves the next line as written below a flag naming no credential, a file holding one, or a user flag above no password', () => {
    expectEachDrawnAsWrittenAsTextAndRow(FLAGS_ENDING_A_LINE_DRAWN)
  })

  test('carries no `-u` or `-U` ending a line to a `file:line:col` or `name:version` below it', () => {
    for (const text of LINES_BELOW_A_SHORT_FLAG) expect(redactSecrets(text), JSON.stringify(text)).toBe(text)
  })

  test('carries nothing to a next line that starts with a flag, in redactSecrets and redactedLine', () => {
    expectEachDrawnAsWritten(FLAGS_ENDING_A_LINE_ABOVE_A_FLAG)
    for (const text of FLAGS_ENDING_A_LINE_ABOVE_A_FLAG.slice(0, 3)) expect(redactedLine(text), JSON.stringify(text)).toBe(text.replace(/\n/g, ' '))
  })

  test('carries nothing from a `--no-` flag, in redactSecrets and redactedLine', () => {
    expectEachDrawnAsWritten(NO_FLAGS_ENDING_A_LINE)
    for (const text of NO_FLAGS_ENDING_A_LINE.slice(0, 2)) expect(redactedLine(text), JSON.stringify(text)).toBe(text.replace(/\n/g, ' '))
  })

  test('carries nothing from a flag alone on its line above a line indented deeper, as help text describes it', () => {
    expectEachDrawnAsWritten(FLAGS_IN_HELP_LAYOUT)
  })

  test('still carries its value to a line indented no deeper, below a flag after more text or after a line continuation', () => {
    expectEachRedacts(FLAGS_ENDING_A_LINE_OUTSIDE_HELP_LAYOUT)
    for (const [text] of FLAGS_ENDING_A_LINE_OUTSIDE_HELP_LAYOUT) expect(redactedLine(text), JSON.stringify(text)).not.toContain('SECRET')
  })

  test('carries no user flag a line continuation ends to a URL or a path below it', () => {
    expectEachDrawnAsWritten(USER_FLAGS_CONTINUED_ABOVE_A_URL_OR_PATH)
  })
})

/**
 * Credential keys that Markdown emphasis or strikethrough wraps, closes on before their separator, or closes on between
 * a colon and the blank after it, on their line or above their value: each value redacted, every marker drawn as
 * written.
 */
const KEYS_EMPHASIS_WRAPS: readonly RedactsAsTextAndRow[] = [
  ['**Password:** hunter2', `**Password:** ${R}`, `**Password:** ${R}`],
  ['- **Token:** value', `- **Token:** ${R}`, `- **Token:** ${R}`],
  ['*password:* value', `*password:* ${R}`, `*password:* ${R}`],
  ['**password**: hunter2', `**password**: ${R}`, `**password**: ${R}`],
  ['__token__: abc123', `__token__: ${R}`, `__token__: ${R}`],
  ['_Password:_ hunter2', `_Password:_ ${R}`, `_Password:_ ${R}`],
  ['***Password:*** hunter2 next', `***Password:*** ${R} next`, `***Password:*** ${R} next`],
  ['**password** = hunter2', `**password** = ${R}`, `**password** = ${R}`],
  ['**API_KEY**=abc123', `**API_KEY**=${R}`, `**API_KEY**=${R}`],
  ['| **password:** | hunter2 |', `| **password:** | ${R} |`, `| **password:** | ${R} |`],
  ['**Password:**\nhunter2', `**Password:**\n${R}`, `**Password:** ${R}`],
  ['**Password:** |\n  hunter2', `**Password:** |\n  ${R}`, `**Password:** ${R}   ${R}`],
  ['**Authorization:** abcdef123456', `**Authorization:** ${R}`, `**Authorization:** ${R}`],
  ['__Authorization:__ abcdef123456', `__Authorization:__ ${R}`, `__Authorization:__ ${R}`],
  ['~~token:~~ abc123SECRET', `~~token:~~ ${R}`, `~~token:~~ ${R}`],
  ['~~Password:~~ hunter2SECRET', `~~Password:~~ ${R}`, `~~Password:~~ ${R}`],
  ['**~~Password:~~** hunter2SECRET', `**~~Password:~~** ${R}`, `**~~Password:~~** ${R}`],
  ['- ~~**Password:**~~ hunter2SECRET', `- ~~**Password:**~~ ${R}`, `- ~~**Password:**~~ ${R}`],
  ['~~token~~: abc123SECRET', `~~token~~: ${R}`, `~~token~~: ${R}`],
  ['~api_key~=abc123SECRET', `~api_key~=${R}`, `~api_key~=${R}`],
  ['~~Password:~~\nhunter2SECRET', `~~Password:~~\n${R}`, `~~Password:~~ ${R}`],
  ['~~Authorization:~~ abcdef123456', `~~Authorization:~~ ${R}`, `~~Authorization:~~ ${R}`],
  ['***Password:***\nhunter2SECRET', `***Password:***\n${R}`, `***Password:*** ${R}`],
]

/** Text that uses `*`, `_` or `~` around no credential key: drawn as written. */
const EMPHASIS_AROUND_NO_KEY = [
  '**Note:** see below', '*bold*', '2*3*4', '__init__', '_private_name_', 'my_var_name', '**Password reset:** see below',
  '~~Note:~~ see below', '~strike~', 'a ~~b~~ c', '~/.config/app', '**~~Password reset:~~** see below',
]

describe('emphasis or strikethrough around a credential key or its separator', () => {
  test('ends neither the key nor its value, so the value is redacted and every marker drawn, in redactSecrets and redactedLine', () => {
    expectEachRedactsAsTextAndRow(KEYS_EMPHASIS_WRAPS)
  })

  test('redacts the value in the run files the deck draws, every marker drawn as written', () => {
    expectEachRedacts(KEYS_EMPHASIS_WRAPS.map(([text, redacted]) => [text, redacted]), drawnRunFile)
  })

  test('leaves text that uses `*`, `_` or `~` around no credential key as written', () => {
    expectEachDrawnAsWrittenAsTextAndRow(EMPHASIS_AROUND_NO_KEY)
    for (const text of EMPHASIS_AROUND_NO_KEY) expect(drawnRunFile(text), JSON.stringify(text)).toBe(text)
  })
})

/** Its letters and digits after a token's prefix, as GitHub writes them. */
const GITHUB_TOKEN_REST = 'abcdefghijklmnopqrstuvwxyz0123456789'

/**
 * Tokens a `_` sets apart or wraps, as a snake_case name or Markdown emphasis writes them, and scheme words `_`
 * emphasis opens: each redacted after its prefix or its scheme.
 */
const TOKENS_UNDERSCORES_SET_APART: readonly RedactsAsTextAndRow[] = [
  ['__sk-ant-api03-abcdefghij__', `__sk-ant-${R}`, `__sk-ant-${R}`],
  [`_ghp_${GITHUB_TOKEN_REST}_`, `_ghp_${R}_`, `_ghp_${R}_`],
  [`x_ghp_${GITHUB_TOKEN_REST}`, `x_ghp_${R}`, `x_ghp_${R}`],
  ['_AKIAIOSFODNN7EXAMPLE_', `_AKIA${R}_`, `_AKIA${R}_`],
  ['__xoxb-123456789012__', `__xoxb-${R}__`, `__xoxb-${R}__`],
  ['_AIzaSyAbcdefghijklmnop_', `_AIza${R}`, `_AIza${R}`],
  ['my_sk_live_abc123', `my_sk_live_${R}`, `my_sk_live_${R}`],
  ['run_github_pat_abcdefghij1234', `run_github_pat_${R}`, `run_github_pat_${R}`],
  ['_eyJhbGciOi.eyJzdWIi.sig_', `_${R}`, `_${R}`],
  ['x_eyJhbGciOi.eyJzdWIi.sig', `x_${R}`, `x_${R}`],
  ['run_AIzaSyAbcdefghijklmnop', `run_AIza${R}`, `run_AIza${R}`],
  ['__Bearer abc123def__', `__Bearer ${R}`, `__Bearer ${R}`],
  ['__ApiKey abc123def__', `__ApiKey ${R}`, `__ApiKey ${R}`],
]

/** Words a `_` joins that hold no token: a prefix with too short a rest, snake_case names, and scheme or header words inside one. */
const UNDERSCORE_WORDS_HOLDING_NO_TOKEN = ['my_ghp_notes', 'snake_case_name', '__init__', 'use_bearer true', 'x_apikey value', 'merge_authorization: granted']

describe('a `_` before or after a token', () => {
  test('sets the token apart as a blank does, so it is redacted after its prefix, in redactSecrets and redactedLine', () => {
    expectEachRedactsAsTextAndRow(TOKENS_UNDERSCORES_SET_APART)
  })

  test('sets the token apart in the run files the deck draws', () => {
    expectEachRedacts(TOKENS_UNDERSCORES_SET_APART.map(([text, redacted]) => [text, redacted]), drawnRunFile)
  })

  test('leaves a word it joins that holds no token as written, a scheme or header word inside a snake_case name among them', () => {
    expectEachDrawnAsWrittenAsTextAndRow(UNDERSCORE_WORDS_HOLDING_NO_TOKEN)
    for (const text of UNDERSCORE_WORDS_HOLDING_NO_TOKEN) expect(drawnRunFile(text), JSON.stringify(text)).toBe(text)
  })
})

/**
 * Values on the line below a key, a header or a scheme ending its line, behind Markdown's block markers there or past
 * the code fence, setext underline and thematic break lines between them: each value redacted, a list item's number, a
 * done task's box and a fence's info string redacted as the value they may be, every other marker and fence drawn as
 * written.
 */
const VALUES_PAST_BLOCK_MARKERS: readonly Redacts[] = [
  [`**Password:**\n${FENCE}\nhunter2SECRET\n${FENCE}`, `**Password:**\n${FENCE}\n${R}\n${FENCE}`],
  [`The database password:\n\n${FENCE}text\nhunter2SECRET\n${FENCE}`, `The database password:\n\n${FENCE}${R}\n${R}\n${FENCE}`],
  [`password:\n${FENCE}\n\nhunter2SECRET\n${FENCE}`, `password:\n${FENCE}\n\n${R}\n${FENCE}`],
  [`password:\n  ${FENCE}\n  hunter2SECRET\n  ${FENCE}`, `password:\n  ${FENCE}\n  ${R}\n  ${FENCE}`],
  ['password:\n````\nhunter2SECRET\n````', `password:\n\`\`\`\`\n${R}\n\`\`\`\``],
  ['password:\n~~~\nhunter2SECRET\n~~~', `password:\n~~~\n${R}\n~~~`],
  ['password:\n~~~ yaml\nhunter2SECRET\n~~~', `password:\n~~~ ${R}\n${R}\n~~~`],
  [`Authorization: Bearer\n${FENCE}\nabcdef0123456789SECRET\n${FENCE}`, `Authorization: Bearer\n${FENCE}\n${R}\n${FENCE}`],
  [`Authorization:\n${FENCE}\nBearer abcdef0123456789SECRET\n${FENCE}`, `Authorization:\n${FENCE}\nBearer ${R}\n${FENCE}`],
  [`curl --token\n${FENCE}\nabc123SECRET\n${FENCE}`, `curl --token\n${FENCE}\n${R}\n${FENCE}`],
  [`password:\n${FENCE}\n-----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----\n${FENCE}`, `password:\n${FENCE}\n-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----\n${FENCE}`],
  ['password:\n* hunter2SECRET', `password:\n* ${R}`],
  ['token:\n* abc123SECRET', `token:\n* ${R}`],
  ['password:\n  * hunter2SECRET', `password:\n  * ${R}`],
  ['password:\n• hunter2SECRET', `password:\n• ${R}`],
  ['password:\n  ◦ hunter2SECRET', `password:\n  ◦ ${R}`],
  ['Bearer\n* abcdef0123456789SECRET', `Bearer\n* ${R}`],
  ['Authorization:\n* Bearer abcdef0123456789SECRET', `Authorization:\n* Bearer ${R}`],
  ['curl --token\n* abc123SECRET', `curl --token\n* ${R}`],
  ['password:\n1. hunter2SECRET', `password:\n${R} ${R}`],
  ['password:\n1) hunter2SECRET', `password:\n${R} ${R}`],
  ['password:\n12. hunter2SECRET', `password:\n${R} ${R}`],
  ['Authorization:\n1) Bearer abcdef0123456789SECRET', `Authorization:\n${R} Bearer ${R}`],
  ['password:\n| hunter2SECRET |', `password:\n| ${R} |`],
  ['password:\n# hunter2SECRET', `password:\n# ${R}`],
  ['password:\n## hunter2SECRET', `password:\n## ${R}`],
  ['password:\n> * hunter2SECRET', `password:\n> * ${R}`],
  ['password:\n> > hunter2SECRET', `password:\n> > ${R}`],
  ['password:\n- [ ] hunter2SECRET', `password:\n- [ ] ${R}`],
  ['password:\n- [x] hunter2SECRET', `password:\n- ${R} ${R}`],
  ['password:\n*\nhunter2SECRET', `password:\n*\n${R}`],
  ['password:\n#\nhunter2SECRET', `password:\n#\n${R}`],
  ['password: \\\n* hunter2SECRET', `password: \\\n* ${R}`],
  ['   password:\n-    old\n+ * newSECRET', `   password:\n-    ${R}\n+ * ${R}`],
  ['password:\n* -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `password:\n* -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  ['> > password: |\n> >   hunter2SECRET', `> > password: |\n> >   ${R}`],
  ['password:\n===\nhunter2SECRET', `password:\n===\n${R}`],
  ['Bearer\n=\n\nabcdef0123456789SECRET', `Bearer\n=\n\n${R}`],
  ['password:\n---\nhunter2SECRET', `password:\n---\n${R}`],
  ['Authorization: Bearer\n---\nabcdef0123456789SECRET', `Authorization: Bearer\n---\n${R}`],
  ['**Password:**\n---\nhunter2SECRET', `**Password:**\n---\n${R}`],
  ['password:\n--\nhunter2SECRET', `password:\n--\n${R}`],
  ['password:\n***\nhunter2SECRET', `password:\n***\n${R}`],
  ['password:\n___\nhunter2SECRET', `password:\n___\n${R}`],
  ['password:\n* * *\nhunter2SECRET', `password:\n* * *\n${R}`],
  ['password:\n_ _ _\nhunter2SECRET', `password:\n_ _ _\n${R}`],
  ['password:\n+++\nhunter2SECRET', `password:\n+++\n${R}`],
  ['Authorization: Bearer\n|\nabcdef0123456789SECRET', `Authorization: Bearer\n|\n${R}`],
  ['Authorization:\n|\nBearer abcdef0123456789SECRET', `Authorization:\n|\nBearer ${R}`],
]

/** Run files writing the markers as character references, as report.md writes `*`, `|` and a backtick. */
const RUN_FILES_WRITING_BLOCK_MARKERS_AS_REFERENCES: readonly Redacts[] = [
  ['&#42;&#42;Password:&#42;&#42;\n&#96;&#96;&#96;text\nhunter2SECRET\n&#96;&#96;&#96;', `**Password:**\n${FENCE}${R}\n${R}\n${FENCE}`],
  ['password:\n&#42; hunter2SECRET', `password:\n* ${R}`],
  ['password:\n&#124; hunter2SECRET &#124;', `password:\n| ${R} |`],
]

/**
 * Fences below a key or a scheme, each with an info string that may be the value itself: the info string redacted and
 * the value carried on to the line below, and a BEGIN marker standing as the info string opening its private key.
 */
const FENCE_INFO_STRINGS_BELOW_A_KEY: readonly Redacts[] = [
  [`password:\n${FENCE}hunter2SECRETabc\nx\n${FENCE}`, `password:\n${FENCE}${R}\n${R}\n${FENCE}`],
  [`password:\n${FENCE}hunter2\nx\n${FENCE}`, `password:\n${FENCE}${R}\n${R}\n${FENCE}`],
  [`password:\n${FENCE}!@#$\nx\n${FENCE}`, `password:\n${FENCE}${R}\n${R}\n${FENCE}`],
  ['password:\n~~~ hunter2 title\nx\n~~~', `password:\n~~~ ${R}\n${R}\n~~~`],
  [`Authorization: Bearer\n${FENCE}yaml`, `Authorization: Bearer\n${FENCE}${R}`],
  [`Authorization: Bearer\n${FENCE}yaml\nabcdef0123456789SECRET\n${FENCE}`, `Authorization: Bearer\n${FENCE}${R}\n${R}\n${FENCE}`],
  [
    `password:\n${FENCE}-----BEGIN PRIVATE KEY-----\nMIIEbody1SECRET\nMIIEbody2SECRET\n-----END PRIVATE KEY-----\n${FENCE}`,
    `password:\n${FENCE}-----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----\n${FENCE}`,
  ],
]

/**
 * Lines passing a value on whose own text ends in a scheme or a header, as a fence's info string may: the line below is
 * read as both values, and what either takes is redacted.
 */
const LINES_PASSING_A_VALUE_ON_THAT_END_IN_A_SCHEME: readonly Redacts[] = [
  ['Authorization:\n```Bearer\nword abcdef0123456789SECRET', `Authorization:\n${FENCE}${R}\n${R} ${R}`],
  ['Authorization:\n## ~~~ Bearer\nhunter2pass |', `Authorization:\n## ~~~ ${R}\n${R} |`],
  ['password:\n``` Authorization: Custom\nhunter2SECRET x', `password:\n${FENCE} ${R}\n${R} x`],
]

/**
 * Lists, headings, tables, fences and breaks below no key ending its line, and a heading or a document marker below one
 * that names a key of its own: drawn as written, a value on its key's own line redacted.
 */
const BLOCKS_BELOW_NO_KEY_ENDING_ITS_LINE: readonly Redacts[] = [
  ['* item\n* item two', '* item\n* item two'],
  ['• item\n• item two', '• item\n• item two'],
  ['1. step\n2. step', '1. step\n2. step'],
  ['# Heading\ntext', '# Heading\ntext'],
  ['Title\n===\ntext', 'Title\n===\ntext'],
  [`${FENCE}\ncode\n${FENCE}`, `${FENCE}\ncode\n${FENCE}`],
  ['| a | b |\n|---|---|', '| a | b |\n|---|---|'],
  ['See the password rules.\n* item one', 'See the password rules.\n* item one'],
  ['password: hunter2SECRET\n* item one', `password: ${R}\n* item one`],
  ['token: abc123SECRET\n\n1. step one', `token: ${R}\n\n1. step one`],
  [`password: hunter2SECRET\n${FENCE}\ncode here\n${FENCE}`, `password: ${R}\n${FENCE}\ncode here\n${FENCE}`],
  ['password:\n# Note: rotate monthly', 'password:\n# Note: rotate monthly'],
  ['password:\n---\nnext_doc: x', 'password:\n---\nnext_doc: x'],
  [`password:\n${FENCE}\n${FENCE}`, `password:\n${FENCE}\n${FENCE}`],
]

/**
 * Numbers ending in `.` or `)` with no word after them on the line below a key or a scheme, alone or behind a block
 * marker: each redacted as the value it may be, as a sentence ends a numeric password.
 */
const NUMBERS_ENDING_THE_LINE_BELOW_A_KEY: readonly Redacts[] = [
  ['The default password:\n123456.', `The default password:\n${R}`],
  ['api_key:\n1234567890.', `api_key:\n${R}`],
  ['token:\n8675309.', `token:\n${R}`],
  ['password:\n123456)', `password:\n${R}`],
  ['password:\n  1234.', `password:\n  ${R}`],
  ['password:\n123456. ', `password:\n${R} `],
  ['Password:\n\n123456.', `Password:\n\n${R}`],
  ['password:\n> 1234.', `password:\n> ${R}`],
  ['secret:\n  - 42.', `secret:\n  - ${R}`],
  ['password:\n* 1)', `password:\n* ${R}`],
  ['Authorization: Bearer\n12345.', `Authorization: Bearer\n${R}`],
]

/**
 * Numbers ending in `.` or `)` on the line below a key or a scheme with only lone block markers or a line continuation
 * after them: each redacted as the value it may be, the markers drawn, and the value carried on to the line below too.
 */
const NUMBERS_BEFORE_LONE_MARKERS_OR_A_LINE_CONTINUATION: readonly Redacts[] = [
  ['password:\n123456. -', `password:\n${R} -`],
  ['password:\n123456. *', `password:\n${R} *`],
  ['password:\n123456. #', `password:\n${R} #`],
  ['password:\n123456) +', `password:\n${R} +`],
  ['password:\n123456. |', `password:\n${R} |`],
  ['password:\n123456. [ ]', `password:\n${R} [ ]`],
  ['password:\n123456. \\', `password:\n${R} \\`],
  ['password:\n> 1234. -', `password:\n> ${R} -`],
  ['Authorization: Bearer\n12345. -', `Authorization: Bearer\n${R} -`],
  ['password:\n123456. -\nnext line', `password:\n${R} -\n${R} line`],
]

/**
 * Block markers a soft blank joins to what follows on the line below a key, a scheme or an Authorization header: a soft
 * blank ends no bare value, so the markers may start the value and are redacted with it, and an Authorization value is
 * read from them too, so a word they make read as a credential is redacted whole. A line of such markers alone still
 * carries the value on.
 */
const MARKERS_A_SOFT_BLANK_JOINS: readonly Redacts[] = [
  [`Authorization:\n1.${NO_BREAK_SPACE}hunter2pass -`, `Authorization:\n${R} -`],
  [`Authorization:\n12.${NO_BREAK_SPACE}abcdefghij -`, `Authorization:\n${R} -`],
  [`Authorization:\n[x]${NO_BREAK_SPACE}abc5556667 -`, `Authorization:\n${R} -`],
  [`Authorization:\n###${NO_BREAK_SPACE}[x]555666 -`, `Authorization:\n${R} -`],
  [`Proxy-Authorization:\n1.${NO_BREAK_SPACE}hunter2pass -`, `Proxy-Authorization:\n${R} -`],
  [`authorization:\n1.${NO_BREAK_SPACE}hunter2pass next`, `authorization:\n${R} next`],
  [`> Authorization:\n> 1.${NO_BREAK_SPACE}hunter2pass -`, `> Authorization:\n> ${R} -`],
  [`Authorization:\n  1)${NO_BREAK_SPACE}hunter2pass -`, `Authorization:\n  ${R} -`],
  [`Authorization:\n1.${IDEOGRAPHIC_SPACE}hunter2pass -`, `Authorization:\n${R} -`],
  [`Authorization:\n1.${NO_BREAK_SPACE}Bearer hunter2pass`, `Authorization:\n${R} Bearer ${R}`],
  [`Authorization:\n1.${NO_BREAK_SPACE}Bearer${NO_BREAK_SPACE}x abcdef0123456789SECRET`, `Authorization:\n${R} Bearer ${R} ${R}`],
  [`password:\n1.${NO_BREAK_SPACE}hunter2SECRET -`, `password:\n${R} ${R} -`],
  [`password:\n*${NO_BREAK_SPACE}hunter2SECRET`, `password:\n${R} ${R}`],
  [`password:\n- [ ]${NO_BREAK_SPACE}hunter2SECRET`, `password:\n- ${R} ${R}`],
  [`password:\n*${NO_BREAK_SPACE}1. hunter2SECRET`, `password:\n${R} ${R}`],
  [`Authorization: Bearer\n*${NO_BREAK_SPACE}abcdef0123456789SECRET`, `Authorization: Bearer\n${R} ${R}`],
  [`password:\n*${NO_BREAK_SPACE}*\nhunter2SECRET`, `password:\n${R}\n${R}`],
  [`password:\n123456.${NO_BREAK_SPACE}-`, `password:\n${R}`],
  [`password:\n123456.${NO_BREAK_SPACE}-\nnext line`, `password:\n${R}\n${R} line`],
]

/** What no reader may draw of MARKERS_A_SOFT_BLANK_JOINS: each value and each word a soft blank joins to a marker. */
const VALUES_A_SOFT_BLANK_JOINS_TO_A_MARKER = /SECRET|hunter2pass|abcdefghij|abc5556667|555666|123456/

/**
 * A list item's number, a done task's box and a marker glued to a number on the line below a key or a scheme: each
 * redacted as the value it may be, whatever the line holds after it, and the value carried on to the line below when
 * the line holds nothing else.
 */
const MARKERS_THAT_MAY_BE_THE_VALUE: readonly Redacts[] = [
  ['password:\n1.\nhunter2SECRET', `password:\n${R}\n${R}`],
  ['password:\n1)\nhunter2SECRET', `password:\n${R}\n${R}`],
  ['password:\n[x]\nhunter2SECRET', `password:\n${R}\n${R}`],
  ['password:\n- [x]\nhunter2SECRET', `password:\n- ${R}\n${R}`],
  ['password:\n1234. Use it once.', `password:\n${R} ${R} it once.`],
  ['password:\n1. token: abc', `password:\n${R} token: ${R}`],
  ['Authorization: Bearer\n1. token: abc', `Authorization: Bearer\n${R} token: ${R}`],
  ['Authorization: Bearer\n1.', `Authorization: Bearer\n${R}`],
  ['Authorization: Bearer\n1.\nabcdef0123456789SECRET', `Authorization: Bearer\n${R}\n${R}`],
  ['password:\n1. -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----', `password:\n${R} -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----`],
  ['password:\n#1', `password:\n${R}`],
  ['password:\n-5', `password:\n-${R}`],
]

const DIGIT = /\d/

describe('a Markdown block marker, fence or break between a key and its value', () => {
  test('is drawn as written, the value after it or on the first line past it redacted, in redactSecrets and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(VALUES_PAST_BLOCK_MARKERS, read)
  })

  test('leaves no part of the value in a row, which redacts to itself', () => {
    for (const [text] of VALUES_PAST_BLOCK_MARKERS) {
      const row = redactedLine(text)
      expect(row, JSON.stringify(text)).not.toContain('SECRET')
      expect(redactedLine(row), JSON.stringify(text)).toBe(row)
    }
  })

  test('is read in a run file once its character references are decoded', () => {
    expectEachRedacts(RUN_FILES_WRITING_BLOCK_MARKERS_AS_REFERENCES, drawnRunFile)
  })

  test('redacts a fence\'s info string below a key as the value it may be, and carries the value on past it', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(FENCE_INFO_STRINGS_BELOW_A_KEY, read)
    for (const [text] of FENCE_INFO_STRINGS_BELOW_A_KEY) expect(redactedLine(text), JSON.stringify(text)).not.toMatch(/SECRET|hunter2|yaml|!@#/)
  })

  test('reads the line below a line passing a value on that ends in a scheme or a header as both values, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(LINES_PASSING_A_VALUE_ON_THAT_END_IN_A_SCHEME, read)
    for (const [text] of LINES_PASSING_A_VALUE_ON_THAT_END_IN_A_SCHEME) expect(redactedLine(text), JSON.stringify(text)).not.toMatch(/SECRET|hunter2pass|\bword\b/)
  })

  test('leaves lists, headings, tables, fences and breaks below no key ending its line as written', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(BLOCKS_BELOW_NO_KEY_ENDING_ITS_LINE, read)
  })

  test('excludes a number ending in `.` or `)` with no word after it, which is read as the value in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(NUMBERS_ENDING_THE_LINE_BELOW_A_KEY, read)
    for (const [text] of NUMBERS_ENDING_THE_LINE_BELOW_A_KEY) expect(redactedLine(text), JSON.stringify(text)).not.toMatch(DIGIT)
  })

  test('redacts a number ending in `.` or `)` before lone block markers or a line continuation, and carries the value on, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(NUMBERS_BEFORE_LONE_MARKERS_OR_A_LINE_CONTINUATION, read)
    for (const [text] of NUMBERS_BEFORE_LONE_MARKERS_OR_A_LINE_CONTINUATION) expect(redactedLine(text), JSON.stringify(text)).not.toMatch(DIGIT)
  })

  test('redacts a list item\'s number, a done task\'s box and a marker glued to a number as the value they may be, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(MARKERS_THAT_MAY_BE_THE_VALUE, read)
    for (const [text] of MARKERS_THAT_MAY_BE_THE_VALUE) expect(redactedLine(text), JSON.stringify(text)).not.toMatch(/\d|SECRET/)
  })

  test('redacts markers a soft blank joins to what follows as the value they may start, an Authorization value read from them too, in redactSecrets, a row and the run files the deck draws', () => {
    for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(MARKERS_A_SOFT_BLANK_JOINS, read)
    for (const [text] of MARKERS_A_SOFT_BLANK_JOINS) expect(redactedLine(text), JSON.stringify(text)).not.toMatch(VALUES_A_SOFT_BLANK_JOINS_TO_A_MARKER)
  })

  test('redacts its own output to the same text', () => {
    const tables = [
      VALUES_PAST_BLOCK_MARKERS, FENCE_INFO_STRINGS_BELOW_A_KEY, BLOCKS_BELOW_NO_KEY_ENDING_ITS_LINE, NUMBERS_ENDING_THE_LINE_BELOW_A_KEY,
      NUMBERS_BEFORE_LONE_MARKERS_OR_A_LINE_CONTINUATION, MARKERS_THAT_MAY_BE_THE_VALUE, MARKERS_A_SOFT_BLANK_JOINS,
      LINES_PASSING_A_VALUE_ON_THAT_END_IN_A_SCHEME,
    ]
    for (const table of tables) for (const read of [redactSecrets, drawnRunFile]) expectEachRedacts(table.map(([, redacted]) => [redacted, redacted]), read)
  })
})

/** The forms of a key or a scheme that leave a value to the line below, as a report or a log writes them. */
const KEYS_LEAVING_A_VALUE_BELOW = ['Password:', '**Password:**', 'API_KEY=', 'Authorization: Bearer']

/** Every block marker the reader names before a value below its key, a list item's number or letter and a task's box among them. */
const BLOCK_MARKERS = ['*', '+', '-', '•', '◦', '▪', '‣', '⁃', '>', '#', '##', '|', '[ ]', '[x]', '[X]', '1.', '1)', '12.', 'a)', 'B.', 'iv.', 'XIV)', '- [ ]', '- [x]']

/**
 * No marker, then each block marker alone, doubled, behind a block quote's `>`, a table row's `|` or a second `>`, and
 * joined to the value by a soft blank, each before the value.
 */
const BLOCK_MARKER_PREFIXES = [
  '',
  ...BLOCK_MARKERS.flatMap(marker => [`${marker} `, `${marker} ${marker} `, `> ${marker} `, `| ${marker} `, `> > ${marker} `, `${marker}${NO_BREAK_SPACE}`]),
]

/** The key forms a YAML block scalar may hold the value of, which a scheme never does. */
const KEYS_TAKING_A_BLOCK_SCALAR = new Set(['Password:', '**Password:**', 'API_KEY='])

/** Block scalar headers before a comment, which may be a table row or a nested block quote whose heading holds the value. */
const BLOCK_SCALAR_HEADERS_BEFORE_A_COMMENT = ['|- # ', '>2 # ', '| #', '|# ', '* |- # ', '1) >2 # ']

/** Each shape of a value and the part of it no reader may draw: a word, digits, digits a sentence ends and a token shape. */
const VALUE_SHAPES: ReadonlyArray<readonly [value: string, secret: string]> = [
  ['hunter2SECRET', 'hunter2SECRET'], ['123456', '123456'], ['123456.', '123456'], ['123456)', '123456'], [`ghp_${GITHUB_TOKEN_REST}`, GITHUB_TOKEN_REST],
]

/** What may end a value's line: nothing, a blank and a lone block marker, or a line continuation. */
const VALUE_LINE_ENDINGS = ['', ' -', ' *', ' +', ' #', ' >', ' |', ' [ ]', ' •', `${NO_BREAK_SPACE}-`, ' \\']

/**
 * Lines between a key and its value's line: fences, setext underlines, thematic breaks, lone markers, numbers and
 * letters, line continuations, HTML tags alone and an alert's marker.
 */
const LINES_BEFORE_THE_VALUE = [
  FENCE, '~~~', '````', `${FENCE}yaml`, '~~~ yaml', `${FENCE}!@#`, '---', '===', '***', '* * *', '___', '+++', '--', '*', '#', '-', '>', '|', '[ ]',
  '[x]', '1.', '1)', '12.', '1. -', '1. \\', '', '\\', 'a)', 'iv.', '<details>', '</summary>', '<br/>', '> [!NOTE]',
]

/** A text holding a value below its key, and the part of the value no reader may draw. */
type ValueBelowAKey = { text: string; secret: string }

/**
 * The cross product of the key forms, the block marker prefixes, the block scalar headers before a comment for a key
 * taking a block scalar, the value shapes and the line endings, then that of the key forms, the lines before the value
 * and the value shapes.
 */
function valuesBelowAKey(): ValueBelowAKey[] {
  const cases: ValueBelowAKey[] = []
  for (const key of KEYS_LEAVING_A_VALUE_BELOW) {
    const prefixes = KEYS_TAKING_A_BLOCK_SCALAR.has(key) ? [...BLOCK_MARKER_PREFIXES, ...BLOCK_SCALAR_HEADERS_BEFORE_A_COMMENT] : BLOCK_MARKER_PREFIXES
    for (const [value, secret] of VALUE_SHAPES) {
      for (const prefix of prefixes) for (const ending of VALUE_LINE_ENDINGS) cases.push({ text: `${key}\n${prefix}${value}${ending}`, secret })
      for (const lineBefore of LINES_BEFORE_THE_VALUE) cases.push({ text: `${key}\n${lineBefore}\n${value}`, secret })
    }
  }
  return cases
}

describe('a value below its key, generated', () => {
  test('draws no part of the value, no mark running into another and the same text when read again, in redactSecrets, a row and the run files the deck draws', { timeoutMs: SUITE_WIDE_TIMEOUT_MS }, () => {
    const problems: string[] = []
    const cases = valuesBelowAKey()
    for (const { text, secret } of cases) {
      for (const [name, read] of PLAIN_READERS) {
        const redacted = readingOf(read, text)
        const isWrong = redacted.includes(secret) || redacted.includes('»»') || redacted.includes('««') || readingOf(read, redacted) !== redacted
        if (isWrong) problems.push(`${name} ${JSON.stringify(text)}: ${JSON.stringify(redacted)}`)
      }
    }
    expect(problems.slice(0, 20), `${problems.length} wrong readings of ${cases.length} texts`).toEqual([])
  })
})

/** What no reader may draw of a value in the generated texts below. */
const GENERATED_SECRET = 'hunter2SECRET'

/** A reader of run text and its name. */
type NamedReader = readonly [name: string, read: (text: string) => string]

/** The readers that draw a text's lines as written: redactSecrets and the run file cleaner. */
const LINE_KEEPING_READERS: readonly NamedReader[] = [['redactSecrets', redactSecrets], ['the run file cleaner', drawnRunFile]]

/** How many readings of `pins` by `readers` draw other than pinned, and the first 20 of them. */
function wrongReadings(pins: readonly Redacts[], readers: readonly NamedReader[]): { count: number; first: string[] } {
  const wrong: string[] = []
  for (const [text, pinned] of pins) {
    for (const [name, read] of readers) {
      const drawn = read(text)
      if (drawn !== pinned) wrong.push(`${name} ${JSON.stringify(text)}: ${JSON.stringify(drawn)}, pinned ${JSON.stringify(pinned)}`)
    }
  }
  return { count: wrong.length, first: wrong.slice(0, 20) }
}

/** Expects every pin drawn as pinned by every reader. */
function expectEachReadAsPinned(pins: readonly Redacts[], readers: readonly NamedReader[]): void {
  const { count, first } = wrongReadings(pins, readers)
  expect(first, `${count} wrong readings of ${pins.length} texts`).toEqual([])
}

/** Expects each text's row to draw no GENERATED_SECRET and no mark running into another, and to read again to itself. */
function expectEachRowDrawsNoSecret(texts: readonly string[]): void {
  const wrong: string[] = []
  for (const text of texts) {
    const row = redactedLine(text)
    const isWrong = row.includes(GENERATED_SECRET) || row.includes('»»') || row.includes('««') || redactedLine(row) !== row
    if (isWrong) wrong.push(`${JSON.stringify(text)}: ${JSON.stringify(row)}`)
  }
  expect(wrong.slice(0, 20), `${wrong.length} wrong rows of ${texts.length} texts`).toEqual([])
}

/** Expects each text drawn as written by redactSecrets, as a row once its line breaks are joined, and as a run file. */
function expectEachDrawnAsWrittenEverywhere(texts: readonly string[]): void {
  expectEachDrawnAsWrittenAsTextAndRow(texts)
  for (const text of texts) expect(drawnRunFile(text), JSON.stringify(text)).toBe(text)
}

/** The separators a key's value may follow on its line: a colon and a blank, or `=` and nothing. */
const SEPARATORS_BEFORE_A_VALUE = [': ', '=']
/** The separators that leave a key's value to the line below when they end the line. */
const SEPARATORS_ENDING_A_LINE = [':', '=']

const titleCase = (word: string): string => `${word.charAt(0).toUpperCase()}${word.slice(1)}`

/** The inline elements a key or its separator may be wrapped in. */
const INLINE_ELEMENTS = ['b', 'strong', 'em', 'i', 'u', 's', 'del', 'ins', 'mark', 'code', 'kbd', 'samp', 'var', 'small', 'span']

type InlineElementWrap = readonly [opening: string, closing: string]

const wrapOf = (name: string): InlineElementWrap => [`<${name}>`, `</${name}>`]

/** Each inline element's opening and closing in lowercase, then elements nested two and three deep, mixing cases. */
const INLINE_ELEMENT_WRAPS: readonly InlineElementWrap[] = [
  ...INLINE_ELEMENTS.map(wrapOf), ['<b><i>', '</i></b>'], ['<strong><em><code>', '</code></em></strong>'], ['<SPAN><Del><u>', '</u></Del></SPAN>'],
]
/** Each inline element's opening and closing in uppercase and in title case. */
const INLINE_ELEMENT_WRAPS_IN_OTHER_CASES: readonly InlineElementWrap[] = INLINE_ELEMENTS.flatMap(name => [wrapOf(name.toUpperCase()), wrapOf(titleCase(name))])

/** `key` and each separator in each of `wraps`, closing on the key or, a blank after it, on the separator. */
function keyHeadsWrappedIn(key: string, wraps: readonly InlineElementWrap[]): string[] {
  return wraps.flatMap(([opening, closing]) => SEPARATORS_BEFORE_A_VALUE.flatMap(separator => [
    `${opening}${key}${closing}${separator}`, `${opening}${key}${separator.trim()}${closing} `,
  ]))
}

/** Every key spelling the generators write in each inline element wrap, and one key in each element written in other cases. */
function keyHeadsInlineElementsWrap(): string[] {
  return [...GENERATED_KEY_SPELLINGS.flatMap(key => keyHeadsWrappedIn(key, INLINE_ELEMENT_WRAPS)), ...keyHeadsWrappedIn('password', INLINE_ELEMENT_WRAPS_IN_OTHER_CASES)]
}

/** Each key head inline elements wrap before its value: the value redacted, the elements drawn as written. */
const keysInlineElementsWrap = (): Redacts[] => keyHeadsInlineElementsWrap().map(head => [`${head}${GENERATED_SECRET}`, `${head}${R}`])

/**
 * Each key head inline elements wrap on a line inside a quote its key's line left open, before a quoted value: read as
 * a key there, as a key emphasis opens is, so its value is redacted and the quote ends before it.
 */
const keysInlineElementsWrapInsideAQuoteLeftOpen = (): Redacts[] => keyHeadsInlineElementsWrap().map(head => [
  `password: "abc\n  x ${head}"${GENERATED_SECRET}" y"`, `password: "${R}\n  ${R} ${head}"${R}" y"`,
])

/** A key's quoted value of each quote kind that its line leaves open, then a blank, and how each draws. */
const QUOTED_VALUES_LEFT_OPEN_BEFORE_A_BLANK: ReadonlyArray<readonly [written: string, drawn: string]> = [
  ['password: "abc ', `password: "${R} `], ['token=\'abc ', `token='${R} `], ['x api_key: `abc ', `x api_key: \`${R} `],
]

/**
 * Each key head inline elements wrap on the line of a quote its key's line leaves open: read as a key word, as one
 * emphasis opens is, so the quoted value ends at the blank before it and the key keeps its own value.
 */
const keysInlineElementsWrapAfterAQuoteLeftOpenOnTheirLine = (): Redacts[] => QUOTED_VALUES_LEFT_OPEN_BEFORE_A_BLANK.flatMap(([opening, drawnOpening]) =>
  keyHeadsInlineElementsWrap().map((head): Redacts => [`${opening}${head}${GENERATED_SECRET}`, `${drawnOpening}${head}${R}`]))

/** A text with each `<`, `>` and `_` written as a numeric reference, as report.ts literal() writes them. */
const withNumericReferences = (text: string): string => text.replace(/[<>_]/g, character => `&#${character.charCodeAt(0)};`)

/** The named references a run file may write characters of a key, its wrap or its separator with. */
const NAMED_REFERENCE_SPELLINGS: ReadonlyArray<readonly [character: string, reference: string]> = [
  ['<', '&lt;'], ['>', '&gt;'], ['_', '&lowbar;'], ['«', '&laquo;'], ['»', '&raquo;'], ['‹', '&lsaquo;'], ['›', '&rsaquo;'], ['=', '&equals;'],
]

/** A text with each character NAMED_REFERENCE_SPELLINGS names written as its named reference. */
const withNamedReferences = (text: string): string => NAMED_REFERENCE_SPELLINGS.reduce((written, [character, reference]) => written.replaceAll(character, reference), text)

/** Inline elements around words that are no credential key, or around a key with no separator: drawn as written. */
const INLINE_ELEMENTS_AROUND_NO_KEY = [
  '<b>Note:</b> see below', '<code>x</code>', '<b>Password reset:</b> see below', '<strong>token</strong> rotates weekly',
  '<em>password</em> is required', '<b>password</b>', '<details><summary>password</summary>', '<kbd>Ctrl</kbd>+<kbd>C</kbd>',
]

describe('inline HTML elements around a credential key or its separator, generated', () => {
  test('end neither the key nor its separator, for every key spelling, element and separator, in redactSecrets, a row and the run files the deck draws', () => {
    expectEachReadAsPinned(keysInlineElementsWrap(), [...LINE_KEEPING_READERS, ['redactedLine', redactedLine]])
  })

  test('open a key word inside a quote its key\'s line left open, as emphasis does, in redactSecrets and the run files the deck draws', () => {
    expectEachReadAsPinned(keysInlineElementsWrapInsideAQuoteLeftOpen(), LINE_KEEPING_READERS)
  })

  test('open a key word that ends a quote its key\'s line leaves open on that line, in redactSecrets, a row and the run files the deck draws', () => {
    expectEachReadAsPinned(keysInlineElementsWrapAfterAQuoteLeftOpenOnTheirLine(), [...LINE_KEEPING_READERS, ['redactedLine', redactedLine]])
  })

  test('are read in a run file that writes them with numeric or named references', () => {
    const encoded = keysInlineElementsWrap().flatMap(([text, drawn]): Redacts[] => [[withNumericReferences(text), drawn], [withNamedReferences(text), drawn]])
    expectEachReadAsPinned(encoded, [['the run file cleaner', drawnRunFile]])
  })

  test('leave text that wraps no credential key and separator as written', () => {
    expectEachDrawnAsWrittenEverywhere(INLINE_ELEMENTS_AROUND_NO_KEY)
  })
})

/** A definition list's term as written: the key alone, in emphasis, in an inline element, or after a word. */
const TERM_FORMS: ReadonlyArray<(key: string) => string> = [key => key, key => `**${key}**`, key => `<b>${key}</b>`, key => `The ${key}`]
/** What stands between a term and its definition's `:`: a line break, a blank line, or a line break and indentation. */
const TERM_DEFINITION_GAPS = ['\n', '\n\n', '\n  ']

/** Every key spelling the generators write as a definition list's term, in each form and gap: the definition redacted. */
function definitionsOfCredentialTerms(): Redacts[] {
  return GENERATED_KEY_SPELLINGS.flatMap(key => TERM_FORMS.flatMap(form => TERM_DEFINITION_GAPS.map((gap): Redacts => [
    `${form(key)}${gap}: ${GENERATED_SECRET}`, `${form(key)}${gap}: ${R}`,
  ])))
}

/** Definitions below a term naming no credential key: drawn as written. */
const DEFINITIONS_OF_OTHER_TERMS = ['Note\n: see below', 'The term\n: its definition', 'password reset\n: see below', 'the token\'s scope\n: read only']

/** A key whose value stands on its own line, above a definition's `:`: the definition drawn as written. */
const DEFINITION_BELOW_A_KEY_HOLDING_ITS_VALUE: Redacts = ['password: hunter2\n: see below', `password: ${R}\n: see below`]

/** A definition list's term inside a quote its key's line left open, its definition a quoted value. */
const TERM_INSIDE_A_QUOTE_LEFT_OPEN: Redacts = ['password: "abc\n  x my-token\n  : "hunter2SECRET" y"', `password: "${R}\n  ${R} my-token\n  : "${R}" y"`]

describe('a definition list\'s term naming a credential key, generated', () => {
  test('has its definition for its value, for every key spelling, term form and gap, in redactSecrets and the run files the deck draws', () => {
    expectEachReadAsPinned(definitionsOfCredentialTerms(), LINE_KEEPING_READERS)
  })

  test('draws no part of its definition in a row', () => {
    expectEachRowDrawsNoSecret(definitionsOfCredentialTerms().map(([text]) => text))
  })

  test('has its definition for its value inside a quote its key\'s line left open', () => {
    expectEachReadAsPinned([TERM_INSIDE_A_QUOTE_LEFT_OPEN], LINE_KEEPING_READERS)
  })

  test('leaves the definition of a term naming no credential key, or below a key holding its value, as written', () => {
    expectEachDrawnAsWrittenEverywhere(DEFINITIONS_OF_OTHER_TERMS)
    expectEachReadAsPinned([DEFINITION_BELOW_A_KEY_HOLDING_ITS_VALUE], LINE_KEEPING_READERS)
  })
})

const ROMAN_ONES = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix']

/** The roman numeral of `value`, from 1 to 39, in lowercase. */
const romanNumeral = (value: number): string => `${'x'.repeat(Math.floor(value / 10))}${ROMAN_ONES[value % 10] ?? ''}`

/** Every list item letter and roman numeral from i to xxxix, in either case, each before `.` and before `)`. */
const LIST_ITEM_LETTER_MARKERS = [...new Set([
  ...'abcdefghijklmnopqrstuvwxyz'.split('').flatMap(letter => [letter, letter.toUpperCase()]),
  ...Array.from({ length: 39 }, (_, index) => romanNumeral(index + 1)).flatMap(numeral => [numeral, numeral.toUpperCase()]),
])].flatMap(marker => [`${marker}.`, `${marker})`])

/** A letter, a roman numeral and a long one of each case, crossed with every key spelling. */
const SAMPLED_LIST_ITEM_LETTER_MARKERS = ['a)', 'B.', 'iv.', 'XIV)', 'xxxviii.']

/**
 * A value below `key` behind each list item marker of `markers`, as the digit markers are read: the marker redacted as
 * the value it may be, and the value after it, behind a block quote's `>` too, or on the line below a marker alone.
 */
function valuesBehindListItemLetters(key: string, markers: readonly string[]): Redacts[] {
  return markers.flatMap((marker): Redacts[] => [
    [`${key}\n${marker} ${GENERATED_SECRET}`, `${key}\n${R} ${R}`],
    [`${key}\n${marker}`, `${key}\n${R}`],
    [`${key}\n${marker}\n${GENERATED_SECRET}`, `${key}\n${R}\n${R}`],
    [`${key}\n> ${marker} ${GENERATED_SECRET}`, `${key}\n> ${R} ${R}`],
  ])
}

/** Every marker below one key, then a few markers below every key spelling and separator ending a line. */
function valuesBelowListItemLetters(): Redacts[] {
  const keys = GENERATED_KEY_SPELLINGS.flatMap(spelling => SEPARATORS_ENDING_A_LINE.map(separator => `${spelling}${separator}`))
  return [...valuesBehindListItemLetters('password:', LIST_ITEM_LETTER_MARKERS), ...keys.flatMap(key => valuesBehindListItemLetters(key, SAMPLED_LIST_ITEM_LETTER_MARKERS))]
}

/** Values behind a list item's letter below a scheme or a header. */
const VALUES_BEHIND_LETTERS_BELOW_A_SCHEME: readonly Redacts[] = [
  ['Authorization: Bearer\na) abcdef0123456789SECRET', `Authorization: Bearer\n${R} ${R}`],
  ['Authorization:\ni. Bearer abcdef0123456789SECRET', `Authorization:\n${R} Bearer ${R}`],
]

/** Lists of letters and roman numerals below no key ending its line: drawn as written. */
const LETTER_LISTS_BELOW_NO_KEY = ['a) first\nb) second', 'Options:\na) one\nb) two', 'See the password rules.\ni. Use a manager.\nii. Rotate it.']

describe('a list item\'s letter or roman numeral between a key and its value, generated', () => {
  test('is read as a list item\'s number is, for every letter and numeral and for every key spelling, in redactSecrets and the run files the deck draws', () => {
    expectEachReadAsPinned([...valuesBelowListItemLetters(), ...VALUES_BEHIND_LETTERS_BELOW_A_SCHEME], LINE_KEEPING_READERS)
  })

  test('leaves no part of the value in a row', () => {
    expectEachRowDrawsNoSecret(valuesBelowListItemLetters().map(([text]) => text))
  })

  test('leaves a list of letters below no key ending its line as written', () => {
    expectEachDrawnAsWrittenEverywhere(LETTER_LISTS_BELOW_NO_KEY)
  })
})

/**
 * Lines of syntax alone, as each draws between a key and its value, and what leads the value's line after it: a block
 * quote's `>` glued to a line of syntax alone or to the value too, as CommonMark reads `>[!NOTE]` as `> [!NOTE]` and
 * `><details>` as `> <details>`.
 */
const SYNTAX_LINES: ReadonlyArray<readonly [line: string, drawn: string, valueLead: string]> = [
  ['<details>', R, ''], ['</summary>', R, ''], ['<br/>', R, ''], ['<br />', R, ''], ['<br /><hr />', R, ''], ['<a href="x/y" />', R, ''],
  ['<details open>', R, ''], ['<details><summary>', R, ''], ['<DETAILS>', R, ''], ['  <details>', `  ${R}`, ''],
  ['> [!NOTE]', `> ${R}`, '> '], ['> [!WARNING]', `> ${R}`, '> '], ['> > [!tip]', `> > ${R}`, '> > '],
  ['>[!NOTE]', R, '> '], ['>[!NOTE]', R, '>'], ['>[!CAUTION]', R, ''], ['> >[!WARNING]', `> ${R}`, '> > '], ['> >[!WARNING]', `> ${R}`, '> >'],
  ['>>[!tip]', R, '> > '],
  ['><details>', R, '> '], ['><details>', R, ''], ['> ><br />', `> ${R}`, '> > '], ['>><br/>', R, '>> '], ['>> </summary>', `>> ${R}`, '>> '],
  ['></summary>', R, ''],
]
/** What follows a line of syntax alone before the value's line: a line break, or a blank line too. */
const LINE_BREAKS_AFTER_SYNTAX = ['\n', '\n\n']

/** A value line's lead as drawn once its value is redacted: what of it a blank does not set apart is the value's word. */
const drawnValueLead = (lead: string): string => lead.replace(/[^ \t]+$/, '')

/** Every key spelling and separator ending a line, above each line of syntax alone and the value: both redacted. */
function valuesPastSyntaxLines(): Redacts[] {
  return GENERATED_KEY_SPELLINGS.flatMap(spelling => SEPARATORS_ENDING_A_LINE.flatMap(separator => SYNTAX_LINES.flatMap(([line, drawn, lead]) =>
    LINE_BREAKS_AFTER_SYNTAX.map((lineBreak): Redacts => [
      `${spelling}${separator}\n${line}${lineBreak}${lead}${GENERATED_SECRET}`, `${spelling}${separator}\n${drawn}${lineBreak}${drawnValueLead(lead)}${R}`,
    ]))))
}

/** Lines of syntax alone below no key ending its line: drawn as written. */
const SYNTAX_LINES_BELOW_NO_KEY = [
  '<details>\nhunter2 is the default', 'Note:\n<details>\ntext', '> [!NOTE]\n> Rotate the token weekly.', '>[!NOTE]\n> Rotate the token weekly.',
  '> >[!WARNING]\n> > Rotate the token weekly.', 'Note:\n<br />\ntext', '><details>\n> Rotate weekly.',
]

/** Each member of a line of syntax alone: every tag form the reader names, then alert markers. */
const SYNTAX_ALONE_MEMBERS = [
  '<details>', '</summary>', '<br/>', '<br />', '<br /><hr />', '<a href="x/y" />', '<details open>', '<details><summary>', '<DETAILS>',
  '[!NOTE]', '[!WARNING]', '[!tip]',
]
/** Every spelling of a block quote prefix: none, then one to three `>`, glued to what follows, set apart by blanks, or both. */
const BLOCK_QUOTE_PREFIXES = ['', '>', '> ', '>  ', '>>', '> >', '>> ', '> > ', '>  >', '>>>', '> > >', '>>> ', '> > > ', '> >>', '>> >']

/** The leads of a value's line behind `prefix`: the prefix set apart from the value by a blank, and glued to it. */
const valueLeadsBehind = (prefix: string): string[] => prefix === '' ? [''] : [`${prefix.trimEnd()} `, prefix.trimEnd()]

type PrefixedSyntaxLine = readonly [line: string, drawn: string, prefix: string]

/** Each member behind each prefix, as it draws between a key and its value: the prefix's markers a blank ends kept, the rest redacted. */
const syntaxLinesBehindEachPrefix = (): PrefixedSyntaxLine[] =>
  BLOCK_QUOTE_PREFIXES.flatMap(prefix => SYNTAX_ALONE_MEMBERS.map((member): PrefixedSyntaxLine => [`${prefix}${member}`, `${drawnValueLead(prefix)}${R}`, prefix]))

/** Keys ending a line above the lines crossing prefixes with members: a bare key and a key in guillemets, each separator. */
const KEYS_ENDING_A_LINE_SAMPLED = ['password:', '«token»=']

/** Every member behind every prefix between a key and its value, the value's line behind the prefix too: both redacted. */
function valuesPastPrefixedSyntaxLines(): Redacts[] {
  return KEYS_ENDING_A_LINE_SAMPLED.flatMap(key => syntaxLinesBehindEachPrefix().flatMap(([line, drawn, prefix]) =>
    LINE_BREAKS_AFTER_SYNTAX.flatMap(lineBreak => valueLeadsBehind(prefix).map((lead): Redacts => [
      `${key}\n${line}${lineBreak}${lead}${GENERATED_SECRET}`, `${key}\n${drawn}${lineBreak}${drawnValueLead(lead)}${R}`,
    ]))))
}

/** Every member behind every prefix, below no line or a line ending in no key, prose behind the prefix after it: drawn as written. */
const prefixedSyntaxLinesBelowNoKey = (): string[] => syntaxLinesBehindEachPrefix().flatMap(([line, , prefix]) =>
  ['', 'Note:\n'].flatMap(above => valueLeadsBehind(prefix).map(lead => `${above}${line}\n${lead}Rotate the token weekly.`)))

describe('a line of syntax alone between a key and its value, generated', () => {
  test('is redacted as the value it may be and passes the value on, for every line and key spelling, in redactSecrets and the run files the deck draws', () => {
    expectEachReadAsPinned(valuesPastSyntaxLines(), LINE_KEEPING_READERS)
  })

  test('leaves no part of the value in a row', () => {
    expectEachRowDrawsNoSecret(valuesPastSyntaxLines().map(([text]) => text))
  })

  test('is drawn as written below no key ending its line', () => {
    expectEachDrawnAsWrittenEverywhere(SYNTAX_LINES_BELOW_NO_KEY)
  })

  test('is read behind every block quote prefix, glued, spaced or nested, for every member, in redactSecrets and the run files the deck draws', () => {
    expectEachReadAsPinned(valuesPastPrefixedSyntaxLines(), LINE_KEEPING_READERS)
  })

  test('behind every block quote prefix leaves no part of the value in a row', () => {
    expectEachRowDrawsNoSecret(valuesPastPrefixedSyntaxLines().map(([text]) => text))
  })

  test('behind every block quote prefix is drawn as written below no key ending its line', () => {
    expectEachDrawnAsWrittenEverywhere(prefixedSyntaxLinesBelowNoKey())
  })
})

/**
 * Block markers a block quote's `>` may be glued to on a value's line, as `>1. ` or `>* ` writes one. A `>` glued to
 * `#` below a key is a block scalar's header before a comment, which is read as a heading.
 */
const MARKERS_BLOCK_QUOTES_GLUE_TO = ['*', '+', '-', '•', '|', '[ ]', '[x]', '1.', '12)', 'a)', 'iv.', 'XIV)']
/** The markers a glued `>` may stand alone with on its line: `>+` and `>-` alone below a key are block scalars' headers. */
const MARKERS_BLOCK_QUOTES_GLUE_TO_ALONE = MARKERS_BLOCK_QUOTES_GLUE_TO.filter(marker => marker !== '+' && marker !== '-')
/** Runs of block quote `>` glued to what follows, alone or behind a block quote's `>` a blank ends. */
const GLUED_BLOCK_QUOTES = ['>', '>>', '> >', '>> >']

/**
 * A value behind each glued run and marker below every key spelling and separator ending a line, and below one key a
 * glued run and marker alone above the value: the run and the marker are one word that may be the value, redacted too.
 */
function valuesBehindGluedBlockQuotes(): Redacts[] {
  const keys = GENERATED_KEY_SPELLINGS.flatMap(spelling => SEPARATORS_ENDING_A_LINE.map(separator => `${spelling}${separator}`))
  const crossed = (markers: readonly string[], form: (glued: string, marker: string) => Redacts): Redacts[] =>
    GLUED_BLOCK_QUOTES.flatMap(glued => markers.map(marker => form(glued, marker)))
  return [
    ...keys.flatMap(key => crossed(MARKERS_BLOCK_QUOTES_GLUE_TO, (glued, marker) => [`${key}\n${glued}${marker} ${GENERATED_SECRET}`, `${key}\n${drawnValueLead(glued)}${R} ${R}`])),
    ...crossed(MARKERS_BLOCK_QUOTES_GLUE_TO_ALONE, (glued, marker) => [`password:\n${glued}${marker}\n${GENERATED_SECRET}`, `password:\n${drawnValueLead(glued)}${R}\n${R}`]),
  ]
}

/** Lines passing a value on that a block quote's `>` may be glued to: fences, setext underlines and thematic breaks. */
const PASSING_LINES_BLOCK_QUOTES_GLUE_TO = [FENCE, '~~~', `${FENCE}yaml`, '---', '===', '***', '___', '+++']

/** Each glued run before each passing line between a key and its value, the value's line behind the run too: both redacted. */
function valuesPastGluedPassingLines(): Redacts[] {
  return KEYS_ENDING_A_LINE_SAMPLED.flatMap(key => GLUED_BLOCK_QUOTES.flatMap(glued => PASSING_LINES_BLOCK_QUOTES_GLUE_TO.flatMap(line =>
    valueLeadsBehind(glued).map((lead): Redacts => [
      `${key}\n${glued}${line}\n${lead}${GENERATED_SECRET}`, `${key}\n${drawnValueLead(glued)}${R}\n${drawnValueLead(lead)}${R}`,
    ]))))
}

/** A nested block quote's `>` run a blank ends, before a value or alone above it: the run kept, the value redacted. */
const VALUES_BEHIND_NESTED_BLOCK_QUOTES: readonly Redacts[] = [
  ['password:\n>> hunter2SECRET', `password:\n>> ${R}`], ['password:\n>>> hunter2SECRET', `password:\n>>> ${R}`],
  ['password:\n> >> hunter2SECRET', `password:\n> >> ${R}`], ['token=\n>>\n>> hunter2SECRET', `token=\n>>\n>> ${R}`],
  ['password:\n>>hunter2SECRET', `password:\n${R}`],
]

/** Glued block quotes before markers and passing lines below no key ending its line: drawn as written. */
const GLUED_BLOCK_QUOTES_BELOW_NO_KEY = ['Note:\n>1. first\n>2. second', '>* item', '>```\n> code', 'Note:\n>---\n> text', '>> quoted twice']

describe('a block quote\'s `>` glued to what follows on a value\'s line, generated', () => {
  test('makes one word that may be the value with the block marker it is glued to, for every marker and key spelling, in redactSecrets and the run files the deck draws', () => {
    expectEachReadAsPinned(valuesBehindGluedBlockQuotes(), LINE_KEEPING_READERS)
  })

  test('before a fence, a setext underline or a thematic break passes the value on, the line redacted whole, in redactSecrets and the run files the deck draws', () => {
    expectEachReadAsPinned(valuesPastGluedPassingLines(), LINE_KEEPING_READERS)
  })

  test('in a run a blank ends is a nested block quote\'s markers, so the value after them is redacted', () => {
    expectEachReadAsPinned(VALUES_BEHIND_NESTED_BLOCK_QUOTES, LINE_KEEPING_READERS)
  })

  test('leaves no part of the value in a row', () => {
    expectEachRowDrawsNoSecret([...valuesBehindGluedBlockQuotes(), ...valuesPastGluedPassingLines(), ...VALUES_BEHIND_NESTED_BLOCK_QUOTES].map(([text]) => text))
  })

  test('below no key ending its line is drawn as written', () => {
    expectEachDrawnAsWrittenEverywhere(GLUED_BLOCK_QUOTES_BELOW_NO_KEY)
  })
})

/** Block scalars' lines ending in a key, as each draws: the first line outside the block is that key's value. */
const KEYS_ENDING_A_BLOCK_LINE: readonly Redacts[] = [['token: |\n  - password:', `token: |\n  - ${R}`], ['password: |\n  x\\npwd:', `password: |\n  ${R}\\n${R}`]]
/** Block lines that pass a value on, indented or behind a block quote's `>`, each with the markers it keeps drawn. */
const BLOCK_LINES_PASSING_A_VALUE_ON: ReadonlyArray<readonly [line: string, markers: string]> = [...SYNTAX_ALONE_MEMBERS, FENCE, '~~~']
  .flatMap(text => ['  ', '> '].map((markers): readonly [string, string] => [`${markers}${text}`, markers]))

/** Each block line passing a value on below each key ending a block line, then the first line outside the block: its value redacted. */
const valuesPastBlockLinesPassingThemOn = (): Redacts[] => KEYS_ENDING_A_BLOCK_LINE.flatMap(([key, drawnKey]) =>
  BLOCK_LINES_PASSING_A_VALUE_ON.map(([line, markers]): Redacts => [`${key}\n${line}\n${GENERATED_SECRET} x`, `${drawnKey}\n${markers}${R}\n${R} x`]))

describe('a block scalar\'s line passing on the value a block line above it left below', () => {
  test('leaves the first line outside the block that value, for every line of syntax alone and fence, in redactSecrets and the run files the deck draws', () => {
    expectEachReadAsPinned(valuesPastBlockLinesPassingThemOn(), LINE_KEEPING_READERS)
  })

  test('leaves no part of the value in a row', () => {
    expectEachRowDrawsNoSecret(valuesPastBlockLinesPassingThemOn().map(([text]) => text))
  })

  test('holding a word instead leaves the first line outside the block as written', () => {
    expectEachReadAsPinned([['token: |\n  - password:\n  x\nhunter2 is the default', `token: |\n  - ${R}\n  ${R}\nhunter2 is the default`]], LINE_KEEPING_READERS)
  })
})

/** Each way a run file may spell a key name with named references: in guillemets, typographic quotes or quotes, or its `_`. */
const REFERENCE_SPELLED_KEYS: ReadonlyArray<(name: string) => readonly [written: string, drawn: string]> = [
  name => [`&laquo;${name}&raquo;`, `«${name}»`],
  name => [`&lsaquo;${name}&rsaquo;`, `‹${name}›`],
  name => [`&ldquo;${name}&rdquo;`, `“${name}”`],
  name => [`&OpenCurlyQuote;${name}&CloseCurlyQuote;`, `‘${name}’`],
  name => [`&quot;${name}&QUOT;`, `"${name}"`],
  name => [name.replaceAll('_', '&lowbar;'), name],
]
/** Separators a run file may write with named references, and as each draws once the value after it is redacted. */
const REFERENCE_SPELLED_SEPARATORS: ReadonlyArray<readonly [written: string, drawn: string]> = [
  ['&colon; ', ': '], ['&colon;&nbsp;', ': '], ['&colon;&ensp;', ': '], ['&colon;&acute;', ': '], ['&equals;', '='], [': ', ': '],
]

/** Every key name the generators write, spelled with named references and crossed with each separator: the value redacted. */
function keysSpelledWithNamedReferences(): Redacts[] {
  return GENERATED_KEY_NAMES.flatMap(name => REFERENCE_SPELLED_KEYS.flatMap(spell => REFERENCE_SPELLED_SEPARATORS.map(([separator, drawnSeparator]): Redacts => {
    const [key, drawnKey] = spell(name)
    return [`${key}${separator}${GENERATED_SECRET}`, `${drawnKey}${drawnSeparator}${R}`]
  })))
}

/** Tokens a run file spells with named references: each redacted after its prefix. */
const TOKENS_SPELLED_WITH_NAMED_REFERENCES: readonly Redacts[] = [
  [`ghp&lowbar;${GITHUB_TOKEN_REST}`, `ghp_${R}`],
  ['ghp&lowbar;abcdefghijklmnopqrstuvwxyz0123', `ghp_${R}`],
  ['github&lowbar;pat&lowbar;11ABCDEFG0123456789', `github_pat_${R}`],
  ['sk&UnderBar;live&UnderBar;abcdefghijklmnop1234', `sk_live_${R}`],
  ['&grave;sk-ant-api03-abcdefghij&grave;', `\`sk-ant-${R}\``],
]

/** A way a character reference writes a character. */
type ReferenceSpelling = (character: string) => string

/** The named reference the decoded set holds for `character`. */
function namedReferenceOf(character: string): string {
  for (const [name, expansion] of NAMED_CHARACTER_REFERENCES) if (expansion === character) return `&${name};`
  throw new Error(`the decoded set names no reference for ${JSON.stringify(character)}`)
}

const codePointOf = (character: string): number => character.codePointAt(0) ?? 0

/** Each spelling of a character as a reference: named, decimal, and hexadecimal after a lowercase or an uppercase `x`. */
const REFERENCE_SPELLINGS: readonly ReferenceSpelling[] = [
  namedReferenceOf,
  character => `&#${codePointOf(character)};`,
  character => `&#x${codePointOf(character).toString(16)};`,
  character => `&#X${codePointOf(character).toString(16).toUpperCase()};`,
]

/** Each spelling of the `&` that starts a reference, as a reference itself: once decoded, the reference stands as written. */
const AMPERSAND_SPELLINGS = ['&amp;', '&AMP;', '&#38;', '&#x26;', '&#X26;']

const GUILLEMET = /[«»‹›]/
const GUILLEMETS = new RegExp(GUILLEMET.source, 'g')

/** A text spelled with character references, and the same text as written with none. */
type ReferenceSpelledText = readonly [spelled: string, written: string]

/**
 * Every key spelling the generators write before each separator, with its guillemets, its separator, or both written as
 * references of each spelling, then the value.
 */
function keysAndSeparatorsSpelledWithReferences(): ReferenceSpelledText[] {
  return GENERATED_KEY_SPELLINGS.flatMap(key => SEPARATORS_BEFORE_A_VALUE.flatMap(separator => REFERENCE_SPELLINGS.flatMap(spell => {
    const spelledKey = key.replace(GUILLEMETS, spell)
    const spelledSeparator = `${spell(separator.charAt(0))}${separator.slice(1)}`
    const heads = [`${key}${spelledSeparator}`, ...(spelledKey === key ? [] : [`${spelledKey}${separator}`, `${spelledKey}${spelledSeparator}`])]
    return heads.map((head): ReferenceSpelledText => [`${head}${GENERATED_SECRET}`, `${key}${separator}${GENERATED_SECRET}`])
  })))
}

/** Tokens whose every `_` is written as a reference of each spelling. */
const tokensSpelledWithReferences = (): ReferenceSpelledText[] => [`ghp_${GITHUB_TOKEN_REST}`, 'github_pat_11ABCDEFG0123456789', 'sk_live_abcdefghijklmnop1234']
  .flatMap(token => REFERENCE_SPELLINGS.map((spell): ReferenceSpelledText => [token.replaceAll('_', spell('_')), token]))

/** The tokens of tokensSpelledWithReferences as a run file draws them once decoded: each redacted after its prefix. */
const DECODED_TOKENS_DRAWN: Readonly<Record<string, string>> = {
  [`ghp_${GITHUB_TOKEN_REST}`]: `ghp_${R}`, github_pat_11ABCDEFG0123456789: `github_pat_${R}`, sk_live_abcdefghijklmnop1234: `sk_live_${R}`,
}

/** Every reference-spelled key, separator and token, read as a run file once decoded: each value or token redacted. */
function referenceSpelledTextsDecoded(): Redacts[] {
  const keys = keysAndSeparatorsSpelledWithReferences().map(([spelled, written]): Redacts => [spelled, `${written.slice(0, -GENERATED_SECRET.length)}${R}`])
  const tokens = tokensSpelledWithReferences().map(([spelled, written]): Redacts => [spelled, DECODED_TOKENS_DRAWN[written] ?? written])
  return [...keys, ...tokens]
}

/**
 * Reference-spelled keys, separators and tokens outside a run file, each as written in redactSecrets and as a row, and
 * the guillemets of every key spelling behind each spelling of their `&`, decoded once by a run file to the reference.
 */
function referenceSpelledResidualPins(): ResidualPin[] {
  const outsideRunFiles = [...keysAndSeparatorsSpelledWithReferences(), ...tokensSpelledWithReferences()]
    .flatMap(([spelled]): ResidualPin[] => [[redactSecrets, spelled, spelled], [redactedLine, spelled, spelled]])
  const behindAnAmpersand = GENERATED_KEY_SPELLINGS.filter(key => GUILLEMET.test(key)).flatMap(key => REFERENCE_SPELLINGS.flatMap(spell => {
    const once = `${key.replace(GUILLEMETS, spell)}: ${GENERATED_SECRET}`
    return AMPERSAND_SPELLINGS.map((ampersand): ResidualPin => [drawnRunFile, once.replaceAll('&', ampersand), once])
  }))
  return [...outsideRunFiles, ...behindAnAmpersand]
}

/** Classes of the characters redaction reads specially, as the derived set of named references names them. */
type SpecialReading = 'ASCII punctuation' | 'guillemet' | 'typographic quote' | 'blank' | 'soft blank'

const ASCII_PUNCTUATION = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'

/** How redaction reads `character` specially, if it does: a soft blank is a blank drawn as a space or a spacing diacritic. */
function specialReadingOf(character: string): SpecialReading | undefined {
  if ([...character].length !== 1) return undefined
  if (ASCII_PUNCTUATION.includes(character)) return 'ASCII punctuation'
  if ('«»‹›'.includes(character)) return 'guillemet'
  if ('“”‘’'.includes(character)) return 'typographic quote'
  if (character === ' ' || character === '\t') return 'blank'
  if (/^[^\S\t\n\r ]$/u.test(character) || /^ \p{M}+$/u.test(character.normalize('NFKC'))) return 'soft blank'
  return undefined
}

/**
 * References outside the derived set, or in another case, or with no `;`: each stays as written, a name an object
 * holds by its prototype too.
 */
const REFERENCES_DRAWN_AS_WRITTEN = [
  '&bogus;', '&Afr;', '&hellip;', '&NewLine;', '&ThickSpace;', '&ZeroWidthSpace;', '&constructor;', '&toString;', '&hasOwnProperty;', '&LAQUO;',
  '&Lowbar;', '&laquo', '&lowbar x', '&;', '&#;',
]

describe('a named character reference in a run file', () => {
  test('of the derived set is one character redaction reads specially, as many of each class as derived', () => {
    const counts: Partial<Record<SpecialReading, number>> = {}
    for (const [name, character] of NAMED_CHARACTER_REFERENCES) {
      const reading = specialReadingOf(character)
      expect(reading, name).toBeDefined()
      if (reading !== undefined) counts[reading] = (counts[reading] ?? 0) + 1
    }
    expect(counts).toEqual({ 'ASCII punctuation': 43, guillemet: 4, 'typographic quote': 10, blank: 1, 'soft blank': 35 })
  })

  test('of the derived set decodes to its character, its `;` written, in one pass', () => {
    for (const [name, character] of NAMED_CHARACTER_REFERENCES) {
      expect(decodeEntities(`&${name};`), name).toBe(character)
      expect(decodeEntities(`&amp;${name};`), name).toBe(`&${name};`)
    }
  })

  test('outside the derived set, in another case or with no `;` stays as written', () => {
    for (const text of REFERENCES_DRAWN_AS_WRITTEN) expect(decodeEntities(text), text).toBe(text)
  })

  test('spelling a key, a wrap or a separator is decoded before redaction, for every key name and separator', () => {
    expectEachReadAsPinned(keysSpelledWithNamedReferences(), [['the run file cleaner', drawnRunFile]])
  })

  test('spelling a token\'s `_` or a quote is decoded, so the token is redacted after its prefix', () => {
    expectEachReadAsPinned(TOKENS_SPELLED_WITH_NAMED_REFERENCES, [['the run file cleaner', drawnRunFile]])
  })
})

describe('a key, its separator or a token spelled with named, decimal or hexadecimal references', () => {
  test('is decoded and redacted in a run file, for every key spelling, separator and spelling', () => {
    expectEachReadAsPinned(referenceSpelledTextsDecoded(), [['the run file cleaner', drawnRunFile]])
  })

  test('is decoded in a run file from numeric references as from named ones', () => {
    expectEachReadAsPinned([
      ['&#171;password&#187;: hunter2SECRET', `«password»: ${R}`], ['&laquo;password&raquo;: hunter2SECRET', `«password»: ${R}`],
      ['&#xAB;password&#XBB;: hunter2SECRET', `«password»: ${R}`], ['&#112;assword: hunter2SECRET', `password: ${R}`],
      [`ghp&#95;${GITHUB_TOKEN_REST}`, `ghp_${R}`],
    ], [['the run file cleaner', drawnRunFile]])
  })
})

/**
 * A run detail whose check log, cancel reason and finding each hold a secret, and whose stop record's transcript path
 * holds a credential-looking word.
 */
function leakyDetail(): RunDetail {
  return {
    runDir: '/repo/.downbeat/runs/demo-plan-0123456789ab',
    events: [],
    checkLogs: [{
      stage: '1', generation: 0, round: 0, index: 0, name: 'Unit tests', status: 'fail', mtimeMs: 1,
      command: 'GITHUB_TOKEN=ghp_Zq7v9xPwZq7v9xPw npm test', message: 'login failed for https://bob:hunter2@registry.example.com', path: '/repo/.downbeat/runs/demo-plan-0123456789ab/1-g0-r0-check-0.log',
    }],
    requests: [{
      id: 'a'.repeat(32), stage: '1', role: 'implementer', round: 0, generation: 0, planned: { model: 'opus', effort: 'high' }, state: 'cancelled', lastTouchMs: 1,
      cancelReason: 'superseded; the retry used\npassword: hunter2',
      stop: { kind: 'SubagentStop', agentId: 'a1111111111112222', models: ['claude-opus-5-5'], efforts: ['high'], transcript: '/home/dev/token=abc123/agent.jsonl' },
    }],
    findings: [{
      stage: '1', id: 'LOG-1', severity: 'major', file: 'src/client.ts', reviewer: 'security', state: 'open', fixedWhen: 'the log no longer holds ANTHROPIC_API_KEY=sk-ant-api03-REALKEY',
      description: 'the client logs `Authorization: Bearer 9f8e7d6c5b4a3f2e1d0c` on each retry', evidence: 'the log reads\npassword:\n  hunter2 after the second retry',
    }],
    unreadRequests: 0,
    waveReceipts: [],
    problems: [],
  }
}

describe('a run detail drawn through cleanRunDetail', () => {
  test('redacts every check command and message and cancel reason, and keeps a stop record\'s transcript path as written', () => {
    const drawn = cleanRunDetail(leakyDetail())
    expect(drawn.checkLogs[0]).toMatchObject({ command: `GITHUB_TOKEN=${R} npm test`, message: `login failed for https[:]//bob:${R}@registry[.]example[.]com`, name: 'Unit tests' })
    expect(drawn.requests[0]?.cancelReason).toBe(`superseded; the retry used password: ${R}`)
    expect(drawn.requests[0]?.stop).toEqual({ kind: 'SubagentStop', agentId: 'a1111111111112222', models: ['claude-opus-5-5'], efforts: ['high'], transcript: '/home/dev/token=abc123/agent.jsonl' })
    expect(JSON.stringify(drawn)).not.toMatch(/hunter2|ghp_Zq7v|9f8e7d6c|REALKEY/)
  })

  test('redacts a finding\'s description, evidence and fix criterion, the text around each secret kept', () => {
    const finding = cleanRunDetail(leakyDetail()).findings?.[0]
    expect(finding?.description).toBe(`the client logs \`Authorization: Bearer ${R}\` on each retry`)
    expect(finding?.evidence).toBe(`the log reads password:   ${R} after the second retry`)
    expect(finding?.fixedWhen).toBe(`the log no longer holds ANTHROPIC_API_KEY=${R}`)
  })

  test('keeps every other field of the detail as it was', () => {
    const detail = leakyDetail()
    const drawn = cleanRunDetail(detail)
    expect({ ...drawn, checkLogs: [], requests: [], findings: [] }).toEqual({ ...detail, checkLogs: [], requests: [], findings: [] })
    expect(drawn.checkLogs[0]?.path).toBe(detail.checkLogs[0]?.path)
    expect(drawn.requests[0]?.planned).toEqual(detail.requests[0]?.planned)
    expect({ ...drawn.findings?.[0], description: '', evidence: '', fixedWhen: '' }).toEqual({ ...detail.findings?.[0], description: '', evidence: '', fixedWhen: '' })
  })
})

/**
 * The texts of leakyDetail holding a secret or a credential-looking word: the free texts of its check log, cancel reason
 * and finding, and its stop record's transcript path.
 */
function leakyDetailTexts(): string[] {
  const { checkLogs, requests, findings } = leakyDetail()
  return [
    ...checkLogs.flatMap(log => [log.command ?? '', log.message ?? '']),
    ...requests.flatMap(request => [request.cancelReason ?? '', request.stop?.transcript ?? '']),
    ...(findings ?? []).flatMap(finding => [finding.description, finding.evidence, finding.fixedWhen]),
  ]
}

/** Each crafted class is read at this size, large enough to repeat its pattern and small enough to read every class quickly. */
const CRAFTED_SAMPLE_SIZE = 4096

/** A line a third reading still changes, a user value two marks reopen in turn, between lines no reading changes. */
const TEXT_STILL_CHANGING_ON_ITS_LAST_READING: Redacts = ['first line\nx -u "--api-key :=-u "Basic y\nlast password: z', `first line\n${R}\nlast password: ${R}`]

/** Texts whose only line of text a third reading still changes, that line settled as one mark, as a text and as a row. */
const TEXTS_SETTLED_AS_ONE_MARK: readonly RedactsAsTextAndRow[] = [
  ['--api-key \\n--token token=x -u "--api-key :=-u "Basic y', R, R],
  ['\n  "Basic password: --token \\\\n-u Basic x -u "--api-key :=-u "Basic y', `\n${R}`, ` ${R}`],
]

/** Every input this suite redacts. */
function* suiteInputs(): Generator<string> {
  for (const { text, untouched } of SHAPES) yield* [text, untouched]
  yield LEAKY_LOG
  const tables: ReadonlyArray<readonly Redacts[]> = [
    [CUT_OFF_PRIVATE_KEY, TOKEN_USERINFO, BLOCK_SCALAR_IN_ONE_ROW, KEY_ALONE_AFTER_A_SCHEME], QUOTED_VALUES, BACKTICK_AND_TWICE_ESCAPED_VALUES,
    MARKED_VALUES_DRAWN, TAGS_AND_ANCHORS_BEFORE_NO_KEY, VALUES_BEFORE_AN_OPENED_KEY_DRAWN, BARE_VALUES_TO_THE_NEXT_BLANK,
    BARE_VALUES_HOLDING_A_DRAWN_BLANK, KEY_LOOKING_WORDS_INSIDE_A_VALUE, KEYS_ENDING_A_VALUE, KEYS_INSIDE_A_VALUE,
    PADDED_WORDS_LEADING_A_VALUE, PADDED_TOKENS_BEFORE_MORE_TEXT, KEYS_LEADING_A_VALUE, VALUES_RUNNING_OVER_A_KEY_WITH_NO_VALUE,
    MARKS_BEFORE_A_KEY, CREDENTIAL_FLAGS, USER_FLAGS_INSIDE_A_VALUE, USER_FLAGS_LED_BY_A_KEY, TYPOGRAPHIC_KEYS,
    TYPOGRAPHIC_KEYS_AFTER_A_WORD, VALUES_HOLDING_ESCAPED_QUOTES, QUOTED_VALUES_BEFORE_A_QUOTED_KEY,
    QUOTED_VALUES_HOLDING_A_KEY_BEFORE_ITS_VALUE, QUOTED_VALUES_HOLDING_A_KEY_PAST_THEIR_CLOSE, KEYS_INSIDE_A_QUOTED_CREDENTIAL,
    QUOTED_VALUES_GLUED_TO_MORE_TEXT, VALUES_ENDING_AT_A_CLOSING_QUOTE, QUOTED_VALUES_HOLDING_AN_APOSTROPHE, LONG_CREDENTIAL_KEYS,
    VALUES_BEFORE_A_KEY_ON_THE_NEXT_LINE, KEYS_A_BRACKET_OPENS_ON_THE_NEXT_LINE, TAGGED_VALUES_ON_THE_NEXT_LINE, FLAGS_ON_THE_NEXT_LINE,
    KEYS_A_TOKEN_SHAPE_COVERS_ON_THE_NEXT_LINE, ONE_ROW_FIELDS, SCHEME_WORDS_THAT_MAY_BE_THE_CREDENTIAL, SCHEMES_BEFORE_A_HEADER,
    AUTHORIZATION_VALUES_AFTER_AN_UNKNOWN_WORD, AUTHORIZATION_VALUES_AFTER_A_KNOWN_SCHEME, AUTHORIZATION_VALUES_HOLDING_AN_ASSIGNMENT,
    AUTHORIZATION_VALUES_HOLDING_A_MARK, AUTHORIZATION_WORDS_AT_THE_TOKEN_LENGTH, KEYS_AFTER_A_SCHEME_DRAWN,
    LINES_AFTER_A_REPLACED_VALUE, NODE_PROPERTIES_ABOVE_NO_INDENTED_LINE, BACKSLASHES_CONTINUING_NO_VALUE, QUOTES_LEAVING_NO_VALUE_BELOW,
    ROWS_AND_SCHEMES_ENDING_A_VALUE_LINE, CREDENTIALS_ADDED_BEFORE_REMOVED_IN_A_DIFF, BLOCKS_WITHIN_AN_ESCAPED_LINE,
    QUOTES_LINES_OF_PAIRED_QUOTES_LEAVE_OPEN, APOSTROPHES_BELOW_A_QUOTE_NO_LINE_CLOSES, [SPACING_DIACRITIC_BESIDE_A_SECRET],
    RUN_FILES_HOLDING_SPACING_DIACRITICS, WORDS_A_SPACE_SETS_APART_FROM_A_CREDENTIAL, DASHED_VALUES_AFTER_A_FLAG,
    USER_VALUES_NEITHER_URL_NOR_PATH, [URL_USERINFO_AFTER_A_USER_FLAG], FLAGS_ENDING_A_LINE_OUTSIDE_HELP_LAYOUT, PIPES_AFTER_A_FLAG,
    CREDENTIALS_IN_AN_ARGUMENT_LIST, PRIVATE_KEYS_BELOW_A_BLOCK_HEADER, [PRIVATE_KEY_BELOW_A_MARKED_BLOCK_HEADER], VALUES_BEFORE_A_PRIVATE_KEY,
    PRIVATE_KEYS_AFTER_NO_CARRIED_VALUE, DIFF_LINES_BEFORE_A_KEY_OR_A_PRIVATE_KEY, DIFF_VALUES_AROUND_A_PRIVATE_KEY,
    VALUES_PAST_BLOCK_MARKERS, FENCE_INFO_STRINGS_BELOW_A_KEY, BLOCKS_BELOW_NO_KEY_ENDING_ITS_LINE,
    RUN_FILES_WRITING_BLOCK_MARKERS_AS_REFERENCES, NUMBERS_ENDING_THE_LINE_BELOW_A_KEY, NUMBERS_BEFORE_LONE_MARKERS_OR_A_LINE_CONTINUATION,
    MARKERS_THAT_MAY_BE_THE_VALUE, MARKERS_A_SOFT_BLANK_JOINS, END_LINES_AT_THEIR_KEYS_INDENTATION, BLOCK_SCALAR_HEADER_COMMENTS_BELOW_A_KEY,
    PRIVATE_KEY_LINES_A_DIFFS_DASH_MAY_LEAD, BLOCK_SCALAR_HEADER_COMMENTS_A_CELL_CLOSES, BLOCK_LINES_ENDING_IN_A_KEY,
    LINES_PASSING_A_VALUE_ON_THAT_END_IN_A_SCHEME,
  ]
  for (const table of tables) for (const [text] of table) yield text
  const splitTables = [
    CREDENTIALS_SPLIT_IN_A_DIFF, NODE_PROPERTIES_ENDING_A_KEY_LINE, VALUES_AFTER_A_LINE_CONTINUATION, QUOTED_VALUES_OVER_LINES,
    VALUES_AFTER_AN_ESCAPED_LINE_BREAK, VALUE_LINES_ENDING_IN_A_HEADER, VALUES_ENDING_THEIR_LINE_AS_A_SCHEME_OR_A_KEY, BLOCK_INDICATORS_BELOW_A_KEY,
    VALUE_LINES_ENDING_IN_A_WORD_THEIR_READING_REDACTS, VALUE_LINES_HOLDING_AN_ESCAPED_LINE_BREAK, QUOTES_NO_LINE_BELOW_CLOSES,
    QUOTED_VALUES_PAST_OTHER_QUOTES, QUOTED_VALUES_HOLDING_APOSTROPHES_OVER_LINES,
  ]
  for (const table of splitTables) for (const { text } of table) yield text
  yield* [...ESCAPED_LINE_BREAKS_HOLDING_NO_SECRET, ...BLOCK_INDICATORS_HOLDING_NO_SECRET]
  for (const { text } of [...CREDENTIALS_STARTING_WITH_A_MARK, ...CREDENTIALS_BEHIND_A_TAG_OR_ANCHOR, ...MARKED_VALUES_BEFORE_A_SECOND_CREDENTIAL, ...VALUES_BEFORE_AN_OPENED_KEY]) yield text
  for (const { text } of [...KEYS_AFTER_A_CLOSING_QUOTE, ...QUOTED_VALUES_OF_NO_ASCII_WORD_CHARACTER_BEFORE_A_KEY, ...twoCredentialLines()]) yield text
  yield* [...VALUES_HOLDING_A_BLANK_BEFORE_AN_OPENED_KEY, ...FLAGS_DRAWN_AS_WRITTEN, ...APOSTROPHE_PROSE, ...AUTHORIZATION_PROSE, ...TEXTS_HOLDING_NO_SECRET]
  yield* [...VALUES_OF_NO_ASCII_WORD_CHARACTER, PADDED_TOKEN_BEFORE_A_KEY_WITH_NO_CREDENTIAL]
  for (const depth of ESCAPE_DEPTHS) yield escapedJson(depth, 'hunter2secretXYZ')
  for (const [text] of [...BLANK_SEPARATED_SECRETS, ...emptyCellSeparatedSecrets()]) yield text
  for (const [, text] of BYPASSES) yield text
  for (const { text } of [...SPLIT_CREDENTIALS, ...MARKED_CREDENTIALS, ...ASSIGNMENTS_AFTER_A_SCHEME]) yield text
  for (const [, build] of CRAFTED_CLASSES) yield build(CRAFTED_SAMPLE_SIZE)
  yield* leakyDetailTexts()
  for (const [text] of VALUES_A_MARK_CHANGES_FOR_A_SECOND_READING) yield text
  yield* quotedUserValuesLedByAKey()
  for (const { text } of [...SECOND_HEADERS_ON_A_LINE, ...headersOnOneLine()]) yield text
  for (const [text] of [...TOKEN_SHAPES_AND_KEYS_COVERING_EACH_OTHER, ...VALUE_LINES_HOLDING_OTHER_SECRETS, ...UNKNOWN_WORDS_ENDING_A_HEADER_LINE, TEXT_STILL_CHANGING_ON_ITS_LAST_READING, ...TEXTS_SETTLED_AS_ONE_MARK]) yield text
  const textAndRowTables = [
    QUOTED_CREDENTIALS_AFTER_A_SCHEME, CREDENTIALS_IN_THE_NEXT_TABLE_CELL, CREDENTIALS_AFTER_A_PRIVATE_KEY_END, WORDS_AFTER_A_PRIVATE_KEY_END, FLAGS_ENDING_A_LINE,
    GUILLEMET_KEYS, CREDENTIALS_A_SPACING_DIACRITIC_JOINS, CREDENTIALS_SOFT_BLANKS_JOIN, SCHEMES_A_SOFT_BLANK_SETS_APART,
    AUTHORIZATION_CREDENTIALS_SOFT_BLANKS_SPLIT_SHORT, CREDENTIALS_AFTER_A_FLAG_CELL, CREDENTIALS_IN_A_BOX_DRAWN_TABLE, KEYS_EMPHASIS_WRAPS,
    TOKENS_UNDERSCORES_SET_APART,
  ]
  for (const table of textAndRowTables) for (const [text] of table) yield text
  yield* [...QUOTED_WORDS_AFTER_NO_SCHEME, ...TABLES_HOLDING_NO_CREDENTIAL, ...FLAGS_ENDING_A_LINE_DRAWN, ...LINES_BELOW_A_SHORT_FLAG]
  yield* [...FLAGS_BEFORE_A_FLAG, ...NO_FLAGS, ...URL_AND_PATH_USER_VALUES, ...FLAGS_ENDING_A_LINE_ABOVE_A_FLAG, ...NO_FLAGS_ENDING_A_LINE]
  yield* [...FLAGS_IN_HELP_LAYOUT, ...USER_FLAGS_CONTINUED_ABOVE_A_URL_OR_PATH, ...ARGUMENT_LISTS_HOLDING_NO_CREDENTIAL]
  yield* [...GUILLEMET_WORDS_DRAWN, ...SPACING_DIACRITICS_IN_PROSE, ...AUTHORIZATION_PROSE_SOFT_BLANKS_JOIN, ...EMPHASIS_AROUND_NO_KEY]
  yield* UNDERSCORE_WORDS_HOLDING_NO_TOKEN
  const generatedTables = [
    keysInlineElementsWrap(), keysInlineElementsWrapInsideAQuoteLeftOpen(), keysInlineElementsWrapAfterAQuoteLeftOpenOnTheirLine(), definitionsOfCredentialTerms(),
    valuesBelowListItemLetters(), valuesPastSyntaxLines(), keysSpelledWithNamedReferences(), valuesPastPrefixedSyntaxLines(), valuesBehindGluedBlockQuotes(),
    valuesPastGluedPassingLines(), referenceSpelledTextsDecoded(), valuesPastBlockLinesPassingThemOn(),
  ]
  for (const table of generatedTables) for (const [text] of table) yield text
  for (const [text] of [TERM_INSIDE_A_QUOTE_LEFT_OPEN, DEFINITION_BELOW_A_KEY_HOLDING_ITS_VALUE, ...VALUES_BEHIND_LETTERS_BELOW_A_SCHEME, ...TOKENS_SPELLED_WITH_NAMED_REFERENCES]) yield text
  for (const [text] of VALUES_BEHIND_NESTED_BLOCK_QUOTES) yield text
  yield* [...INLINE_ELEMENTS_AROUND_NO_KEY, ...DEFINITIONS_OF_OTHER_TERMS, ...LETTER_LISTS_BELOW_NO_KEY, ...SYNTAX_LINES_BELOW_NO_KEY, ...REFERENCES_DRAWN_AS_WRITTEN]
  yield* [...prefixedSyntaxLinesBelowNoKey(), ...GLUED_BLOCK_QUOTES_BELOW_NO_KEY]
}

/**
 * In how many tests the run file cleaner draws every input of the suite and draws each drawing again, each test an
 * equal share of the inputs, so that none nears its time limit.
 */
const RUN_FILE_SHARES = 3

describe('redacting a redacted text', () => {
  test('settles a text still changing on its last reading by drawing each line that reading changed as one mark', () => {
    const [text, settled] = TEXT_STILL_CHANGING_ON_ITS_LAST_READING
    expect(redactSecrets(text)).toBe(settled)
    expect(redactSecrets(settled)).toBe(settled)
  })

  test('settles a text whose only line of text still changes on its last reading as one mark, as a text and as a row', () => {
    expectEachRedactsAsTextAndRow(TEXTS_SETTLED_AS_ONE_MARK)
  })

  test('leaves a mark alone as it is, as a text no reading settles is drawn', () => {
    expect(redactSecrets(R)).toBe(R)
    expect(redactedLine(R)).toBe(R)
  })

  test('changes nothing, for every input of this suite', { timeoutMs: SUITE_WIDE_TIMEOUT_MS }, () => {
    const changed: string[] = []
    let count = 0
    for (const text of suiteInputs()) {
      const once = readingOf(redactSecrets, text)
      const twice = readingOf(redactSecrets, once)
      if (twice !== once) changed.push(`${JSON.stringify(text.slice(0, 200))}: ${JSON.stringify(once.slice(0, 200))} -> ${JSON.stringify(twice.slice(0, 200))}`)
      count += 1
    }
    expect(changed.slice(0, 20), `${changed.length} of ${count} inputs changed`).toEqual([])
  })

  test('changes nothing read again as a row, for every input of this suite', { timeoutMs: SUITE_WIDE_TIMEOUT_MS }, () => {
    const changed: string[] = []
    for (const text of suiteInputs()) {
      const row = readingOf(redactedLine, text)
      const again = readingOf(redactedLine, row)
      if (again !== row) changed.push(`row ${JSON.stringify(row.slice(0, 200))} -> ${JSON.stringify(again.slice(0, 200))}`)
    }
    expect(changed.slice(0, 20), `${changed.length} changed`).toEqual([])
  })

  for (let share = 0; share < RUN_FILE_SHARES; share += 1) {
    test(`changes nothing drawn again as a run file, for every input of this suite, share ${share + 1} of ${RUN_FILE_SHARES}`, { timeoutMs: SUITE_WIDE_TIMEOUT_MS }, () => {
      const changed: string[] = []
      let index = 0
      for (const text of suiteInputs()) {
        index += 1
        if (index % RUN_FILE_SHARES !== share) continue
        const drawn = readingOf(drawnRunFile, text)
        const again = readingOf(drawnRunFile, drawn)
        if (again !== drawn) changed.push(`run file ${JSON.stringify(drawn.slice(0, 200))} -> ${JSON.stringify(again.slice(0, 200))}`)
      }
      expect(changed.slice(0, 20), `${changed.length} changed`).toEqual([])
    })
  }

  test('never draws a mark that runs into another, for every input of this suite', { timeoutMs: SUITE_WIDE_TIMEOUT_MS }, () => {
    const doubled: string[] = []
    for (const text of suiteInputs()) {
      for (const redacted of [readingOf(redactSecrets, text), readingOf(redactedLine, text), readingOf(drawnRunFile, text)]) {
        if (redacted.includes('»»') || redacted.includes('««')) doubled.push(`${JSON.stringify(text.slice(0, 200))}: ${JSON.stringify(redacted.slice(0, 200))}`)
      }
    }
    expect(doubled.slice(0, 20), `${doubled.length} drawn`).toEqual([])
  })
})

const GENERATED_LINE_COUNT = 20_000

describe('generated lines of credential keys, separators, values and gaps', () => {
  test('draw no value, no mark running into another, and the same text when redacted again', { timeoutMs: SUITE_WIDE_TIMEOUT_MS }, () => {
    const random = seededRandom(SUITE_GENERATED_LINE_SEED)
    const drawnWrongly: string[] = []
    for (let index = 0; index < GENERATED_LINE_COUNT; index += 1) {
      const { text, markers } = generatedLine(random)
      const once = redactSecrets(text)
      const twice = redactSecrets(once)
      const row = redactedLine(text)
      const isDrawnRightly = twice === once
        && [once, row].every(result => !result.includes('»»') && !result.includes('««'))
        && markers.every(marker => !once.includes(marker) && !row.includes(marker))
      if (!isDrawnRightly) drawnWrongly.push(`${JSON.stringify(text)} -> ${JSON.stringify(once)} -> ${JSON.stringify(twice)}`)
    }
    expect(drawnWrongly.slice(0, 10), `${drawnWrongly.length} of ${GENERATED_LINE_COUNT} drawn wrongly`).toEqual([])
  })
})

const RANDOM_TEXT_SEEDS = [20_261_021, 20_261_022]
const RANDOM_TEXTS_PER_SEED = 10_000

/** Why a text redacts wrongly: a redacted text that redacts to another, or a secret drawn. */
function randomTextProblems(text: string): string[] {
  const once = redactSecrets(text)
  const row = redactedLine(text)
  const problems: string[] = []
  if (redactSecrets(once) !== once) problems.push(`redacts again to ${JSON.stringify(redactSecrets(once))}`)
  if (redactSecrets(row) !== row || redactedLine(row) !== row) problems.push(`its row ${JSON.stringify(row)} redacts again to another`)
  for (const result of [once, row]) if (result.includes(RANDOM_TEXT_SECRET_MARKER)) problems.push(`draws a secret in ${JSON.stringify(result)}`)
  return problems
}

describe('random texts of keys, separators, quotes, escapes, blanks, marks, token shapes and flags', () => {
  test('redact to texts that redact to themselves and draw no secret', { timeoutMs: SUITE_WIDE_TIMEOUT_MS }, () => {
    const failing: string[] = []
    for (const seed of RANDOM_TEXT_SEEDS) {
      const random = seededRandom(seed)
      for (let index = 0; index < RANDOM_TEXTS_PER_SEED; index += 1) {
        const text = randomText(random)
        const problems = randomTextProblems(text)
        if (problems.length > 0) failing.push(`${JSON.stringify(text)}: ${problems.join('; ')}`)
      }
    }
    expect(failing.slice(0, 10), `${failing.length} of ${RANDOM_TEXT_SEEDS.length * RANDOM_TEXTS_PER_SEED} redacted wrongly`).toEqual([])
  })
})

/** The words NFKC writes for U+FDFA after the first, which joins the value before it: a bare value ends at the space between. */
const LIGATURE_WORDS_AFTER_THE_FIRST = '\u{627}\u{644}\u{644}\u{647} \u{639}\u{644}\u{64a}\u{647} \u{648}\u{633}\u{644}\u{645}'

/** A reading that draws a known residual, a text it reads and the text it draws today. */
type ResidualPin = readonly [read: (text: string) => string, text: string, drawn: string]

/** A residual of redaction: the rule KNOWN_RESIDUAL_RULES of redact.ts names it by, why it stays, and its texts as drawn today. */
type KnownResidual = { rule: string; reason: string; pins: readonly ResidualPin[] }

/**
 * Every residual redaction leaves, in the order KNOWN_RESIDUAL_RULES names them: each pin holds today's drawing, so a
 * change that closes a residual, or widens it, changes its pin on purpose.
 */
const KNOWN_RESIDUALS: readonly KnownResidual[] = [
  {
    rule: 'a continuation line of a quoted value whose own quotes pair',
    reason: 'no rule tells such a line apart from code below a quote its key line left open',
    pins: [[redactSecrets, 'password: \'abc\n  ab"c\'d"', `password: '${R}\n  ab"c'd"`]],
  },
  {
    rule: 'a key cell with no separator',
    reason: 'a word alone in a cell names no key, or every table that mentions a credential would lose its next cell',
    pins: [[redactSecrets, '| password | SECRET |', '| password | SECRET |']],
  },
  {
    rule: '`-p` before a password',
    reason: '`-p` is no credential flag: nearly every `-p` a run prints is `tsc -p`, a port or a path, which stay drawn',
    pins: [[redactSecrets, 'mysql -pSECRET', 'mysql -pSECRET'], [redactSecrets, 'mysql -p SECRET', 'mysql -p SECRET'], [redactSecrets, 'mysql -p\nSECRET', 'mysql -p\nSECRET']],
  },
  {
    rule: 'a user flag ending its line',
    reason: 'a short flag ending a line carries nothing, so `file:line:col` below `git add -u` and `name:version` below `pip install -U` stay drawn',
    pins: [[redactSecrets, 'curl -u\nbob:pw', 'curl -u\nbob:pw']],
  },
  {
    rule: 'CSV-doubled quotes around a credential',
    reason: 'a doubled quote reads as an empty quoted value, so the credential after it reads as another word',
    pins: [[redactSecrets, 'Bearer ""tok""', 'Bearer ""tok""'], [redactSecrets, 'Authorization: Bearer ""abcdef123456""', `Authorization: ${R} ""abcdef123456""`]],
  },
  {
    rule: 'a key inside a quoted value no credential key opens',
    reason: 'its bare value runs on to the next blank, past that value\'s closing quote: an accepted over-redaction',
    pins: [[redactSecrets, '"password:\n  hunter2", "y"', `"password:\n  ${R} "y"`], [redactSecrets, '{"note": "token=abc", "x": 1}', `{"note": "token=${R} "x": 1}`]],
  },
  {
    rule: 'a `name:version` after `-U`',
    reason: 'curl\'s `-U proxyuser:pw` holds a password and no rule tells a version from one: an over-redaction',
    pins: [[redactSecrets, 'pip install -U name:1.0', `pip install -U name:${R}`]],
  },
  {
    rule: 'a token shape inside guillemets',
    reason: 'the mark meets the closing guillemet and draws `»»`, though no character of the token is drawn',
    pins: [[redactSecrets, '«sk-ant-abctoken»', `«sk-ant-${R}»`]],
  },
  {
    rule: 'a run of more than three `*` or `_`, of more than two `~`, or of `~` between them, around a key or its separator',
    reason: 'one to three `*` or `_` with one or two `~` before or after them, as Markdown emphasis and strikethrough write a run, end neither a key nor its value; a longer or interleaved run ends the key, or after a colon is read as the value a blank ends',
    pins: [
      [redactSecrets, 'password****: hunter2', 'password****: hunter2'],
      [redactSecrets, '****Password:**** hunter2', `****Password:${R} hunter2`],
      [redactSecrets, '~~~token:~~~ abc123SECRET', `~~~token:${R} abc123SECRET`],
      [redactSecrets, '*~~*token:*~~* abc123SECRET', `*~~*token:${R} abc123SECRET`],
    ],
  },
  {
    rule: 'more than three inline HTML elements, or another element, closing on a key or its separator',
    reason: 'up to three of the inline elements, as `<b><i><u>` nests them, end neither a key nor its value, as an emphasis run does; a fourth, or an element such as `<a>` or `<sup>`, ends the key, or after a colon is read as the value a blank ends',
    pins: [
      [redactSecrets, '<b><i><u><s>password</s></u></i></b>: hunter2SECRET', '<b><i><u><s>password</s></u></i></b>: hunter2SECRET'],
      [redactSecrets, '<b><i><u><s>password:</s></u></i></b> hunter2SECRET', `<b><i><u><s>password:${R} hunter2SECRET`],
      [redactSecrets, '<a>password</a>: hunter2SECRET', '<a>password</a>: hunter2SECRET'],
      [drawnRunFile, '<sup>token</sup>=abc123SECRET', '<sup>token</sup>=abc123SECRET'],
    ],
  },
  {
    rule: 'emphasis closing right after `=` before a blank',
    reason: 'a run of `*` right after `=` is read as the value, as `DB_PASSWORD=***` masks one, so the word after the blank stays drawn',
    pins: [[redactSecrets, '**API_KEY=** abc123', `**API_KEY=${R} abc123`]],
  },
  {
    rule: 'a masked value glued to its key\'s colon at a line end',
    reason: 'a run of `*` right after a colon ending its line is read as emphasis closing on the key, as `***Password:***` writes it, so the first word of the line below is redacted as the value: an over-redaction',
    pins: [[redactSecrets, 'password:***\nThe build passed', `password:***\n${R} build passed`], [drawnRunFile, 'password:***\nThe build passed', `password:***\n${R} build passed`]],
  },
  {
    rule: 'prose a soft blank joins after `authorization:`',
    reason: 'a soft blank joins an Authorization value\'s words into one, which reads as a credential: an accepted over-redaction',
    pins: [
      [redactSecrets, `Merge authorization: when${NO_BREAK_SPACE}ready`, `Merge authorization: ${R}`],
      [redactSecrets, `Merge authorization: see${NO_BREAK_SPACE}section${NO_BREAK_SPACE}4.2 next`, `Merge authorization: ${R} next`],
    ],
  },
  {
    rule: 'guillemets reversed or spaced around a key',
    reason: 'only `«…»` and `‹…›` hugging a credential name set it apart as a key',
    pins: [[redactSecrets, '»password«: hunter2', '»password«: hunter2'], [redactSecrets, '« password » : hunter2', '« password » : hunter2']],
  },
  {
    rule: 'an Arabic ligature NFKC writes with spaces',
    reason: 'U+FDFA and U+FDFB fold to words and spaces, and a space ends a bare value',
    pins: [[redactSecrets, 'password: abc\u{fdfa}SECRET next', `password: ${R} ${LIGATURE_WORDS_AFTER_THE_FIRST}SECRET next`]],
  },
  {
    rule: 'a glued quote closing a value on a line below',
    reason: 'a quote between word characters is an apostrophe, as in `it\'s.js`, so it closes no value its key line left open',
    pins: [
      [redactSecrets, 'password: \'abc\n  defSECRET\'ghi', `password: '${R}\n  defSECRET'ghi`],
      [redactSecrets, 'password: "abc\n  defSECRET"ghi next', `password: "${R}\n  defSECRET"ghi next`],
    ],
  },
  {
    rule: 'a mark starting a quote left open',
    reason: 'a mark alone is what a quote left open holds, so a redacted text redacts to itself',
    pins: [[redactSecrets, `password: "${R} hunter2`, `password: "${R} hunter2`], [redactedLine, 'password: "abc\nhunter2secret', `password: "${R} hunter2secret`]],
  },
  {
    rule: 'a closing quote glued to an outer quote',
    reason: 'a quote right after a closing quote glues more text to the value, which runs to the next blank: an over-redaction',
    pins: [[redactSecrets, 'run("PASSWORD=\'abc\'")', `run("PASSWORD='${R}`]],
  },
  {
    rule: 'a second string literal after a blank',
    reason: 'a quoted value ends at its closing quote, and a string a blank sets apart, as implicit concatenation writes it, is another word',
    pins: [[redactSecrets, 'password = "abc" "defSECRET"', `password = "${R}" "defSECRET"`]],
  },
  {
    rule: 'a glued string of another quote kind holding a blank',
    reason: 'a value glued to more text runs to the next blank, not to the glued string\'s closing quote',
    pins: [[redactSecrets, 'PASSWORD="abc"\'def ghiSECRET\' next', `PASSWORD="${R} ghiSECRET' next`]],
  },
  {
    rule: 'a quoted user value glued to more text',
    reason: 'the mark over its password leaves the quote before the user open, which runs to the line\'s end: an over-redaction',
    pins: [[redactSecrets, 'curl -u \'bob:pw\'x https://example.com/path --verbose', `curl -u 'bob:${R}`]],
  },
  {
    rule: 'a credential flag\'s value shaped like a flag',
    reason: 'a flag after a credential flag is its next option, not its value, on its line or the next, a diff\'s `-` glued to it',
    pins: [
      [redactSecrets, 'run --token --hunter2SECRET', 'run --token --hunter2SECRET'],
      [redactSecrets, 'mysql --password -x', 'mysql --password -x'],
      [redactSecrets, 'curl --token\n-x SECRET', 'curl --token\n-x SECRET'],
      [redactSecrets, '-curl --token\n--Abc123SECRET', '-curl --token\n--Abc123SECRET'],
      [redactSecrets, 'cmd --password\n-u root', 'cmd --password\n-u root'],
    ],
  },
  {
    rule: 'a soft blank after a flag-shaped value',
    reason: 'a soft blank ends a flag word, though it ends no bare value',
    pins: [[redactSecrets, `run --token -x${NO_BREAK_SPACE}SECRET`, `run --token -x${NO_BREAK_SPACE}SECRET`]],
  },
  {
    rule: 'a user value whose user part holds `/`',
    reason: 'a `/` before the first colon reads as a path, and `://` at it, or the `[:]//` links.ts\'s defang writes, as a URL, neither holding a password',
    pins: [
      [redactSecrets, 'curl --ntlm -u CORP/alice:SECRET https://intranet', 'curl --ntlm -u CORP/alice:SECRET https://intranet'],
      [redactSecrets, 'curl -u bob://SECRET', 'curl -u bob://SECRET'],
      [redactSecrets, 'curl -u bob[:]//SECRET', 'curl -u bob[:]//SECRET'],
    ],
  },
  {
    rule: 'help text read as a one-row field',
    reason: 'a row joins a flag to its description, whose first word then reads as the flag\'s value: an over-redaction',
    pins: [[redactedLine, '  --token\n      The API token to use', `  --token       ${R} API token to use`]],
  },
  {
    rule: 'a block marker or a fence a row joins after a key or a scheme',
    reason: 'a row joins a line ending in a key or a scheme to the line below, whose value is redacted first, so the marker or the fence starting that line is then read as the value too: an over-redaction',
    pins: [
      [redactedLine, 'password:\n* hunter2SECRET', `password: ${R} ${R}`],
      [redactedLine, 'password:\n- hunter2SECRET', `password: ${R} ${R}`],
      [redactedLine, 'password:\n# hunter2SECRET', `password: ${R} ${R}`],
      [redactedLine, `**Password:**\n${FENCE}\nhunter2SECRET\n${FENCE}`, `**Password:** \`${R}`],
      [redactedLine, 'password:\n~~~\nhunter2SECRET\n~~~', `password: ${R} ${R} ~~~`],
    ],
  },
  {
    rule: 'a carried value line naming a key of its own',
    reason: 'a line holding `word :` reads as a key, so it takes no value from the line above',
    pins: [[redactSecrets, 'password:\nhunter2 : x', 'password:\nhunter2 : x']],
  },
  {
    rule: 'a comment line between a key and its value',
    reason: 'a `#` starting the line below a key reads as a heading\'s marker, so the comment\'s first word is read as the value and the line below the comment stays drawn; a `#` glued to its first word is part of that word, so the whole word is read as the value',
    pins: [
      [redactSecrets, 'password:\n# set from the vault\n  hunter2SECRET', `password:\n# ${R} from the vault\n  hunter2SECRET`],
      [redactSecrets, 'password:\n#1\nhunter2SECRET', `password:\n${R}\nhunter2SECRET`],
    ],
  },
  {
    rule: 'a word of other symbols before a value below its key',
    reason: 'a value may be symbols alone, so only Markdown\'s block markers and bullet glyphs are read as markers before it, and any other word of symbols starting the line is read as the value',
    pins: [
      [redactSecrets, 'password:\n→ hunter2SECRET', `password:\n${R} hunter2SECRET`],
      [redactSecrets, 'password:\n– hunter2SECRET', `password:\n${R} hunter2SECRET`],
      [redactSecrets, 'password:\n** hunter2SECRET', `password:\n${R} hunter2SECRET`],
    ],
  },
  {
    rule: 'a block marker or a comment\'s `#` after a key or a scheme on its line',
    reason: 'Markdown\'s block markers start a line, so one after a key\'s separator on its line is read as the value a blank ends, as a comment\'s `#` is, and the word after it stays drawn, a scheme\'s credential starts with no marker, and a `|` before a comment with no `|` after it to close a cell is read as a block scalar header, its comment drawn',
    pins: [
      [redactSecrets, 'password: # hunter2SECRET', `password: ${R} hunter2SECRET`],
      [redactSecrets, 'password: * hunter2SECRET', `password: ${R} hunter2SECRET`],
      [redactSecrets, 'password: - hunter2SECRET', `password: ${R} hunter2SECRET`],
      [redactSecrets, 'password: 1. hunter2SECRET', `password: ${R} hunter2SECRET`],
      [redactSecrets, 'password: > hunter2SECRET', `password: ${R} hunter2SECRET`],
      [redactSecrets, 'Bearer * abcdef0123456789SECRET', 'Bearer * abcdef0123456789SECRET'],
      [redactSecrets, 'password: | # hunter2SECRET', 'password: | # hunter2SECRET'],
    ],
  },
  {
    rule: 'a block marker a soft blank joins to what follows, below a key or a header',
    reason: 'a soft blank ends no bare value, so the marker may start the value and is redacted, a marker of prose below an Authorization header too: an over-redaction',
    pins: [
      [redactSecrets, `password:\n*${NO_BREAK_SPACE}hunter2SECRET`, `password:\n${R} ${R}`],
      [redactSecrets, `Authorization:\n*${NO_BREAK_SPACE}when ready`, `Authorization:\n${R} when ready`],
    ],
  },
  {
    rule: 'a comment after a block scalar header below its key',
    reason: 'a table row\'s `|` or a nested block quote\'s `>` before a heading reads as a header and its comment, which may hold the value, so the comment\'s first word is redacted, a word of a YAML comment too: an over-redaction',
    pins: [[redactSecrets, 'password:\n  | # the value below\n    hunter2SECRET', `password:\n  | # ${R} value below\n    ${R}`]],
  },
  {
    rule: 'a quoted value carried onto a BEGIN line',
    reason: 'a BEGIN line ends a quote its key line left open, as a key of its own does, so the quote reads as closed by no line',
    pins: [
      [
        redactSecrets,
        'password: "abc\n  defSECRET -----BEGIN PRIVATE KEY-----\nMIIEbodySECRET\n-----END PRIVATE KEY-----\n  x"',
        `password: "${R}\n  defSECRET -----BEGIN PRIVATE KEY-----\n${R}\n-----END PRIVATE KEY-----\n  x"`,
      ],
    ],
  },
  {
    rule: 'a private key that is a value on one side of a diff',
    reason: 'a line holding nothing before its BEGIN marker holds no value, so the first line of the other side after the END line takes no counterpart',
    pins: [
      [
        redactSecrets,
        'password:\n------BEGIN PRIVATE KEY-----\n-MIIEbodySECRET\n------END PRIVATE KEY-----\n+ newSECRET',
        `password:\n------BEGIN PRIVATE KEY-----\n${R}\n------END PRIVATE KEY-----\n+ newSECRET`,
      ],
    ],
  },
  {
    rule: 'a list item\'s or block quote\'s marker shifting a quoted continuation or block scalar',
    reason: 'a line\'s markers are a diff\'s `-` or `+` and one `>` only, so a line indented under a list item\'s text, or behind its key\'s block quote markers, reads as no deeper than its key: it ends a quoted value, and a block scalar\'s first such line is read as its whole value',
    pins: [
      [redactSecrets, '- password: "abc\n  defSECRET"', `- password: "${R}\n  defSECRET"`],
      [redactSecrets, '> password: "abc\n> defSECRET"', `> password: "${R}\n> defSECRET"`],
      [drawnRunFile, '- password: |\n  line1\n  hunter2SECRET', `- password: |\n  ${R}\n  hunter2SECRET`],
      [drawnRunFile, '> > password: |\n> >   line1\n> >   hunter2SECRET', `> > password: |\n> >   ${R}\n> >   hunter2SECRET`],
    ],
  },
  {
    rule: 'an END line at the indentation of its block\'s or quoted value\'s key',
    reason: 'its first dash may be the `-` a diff prints before a removed line, which puts the line inside the value, so the whole line is drawn as one mark, its END marker too: an over-redaction',
    pins: [[redactSecrets, 'token: |\n-----END PRIVATE KEY-----\nnext: x', `token: |\n${R}\nnext: x`]],
  },
  {
    rule: 'a key ending a block scalar\'s line inside an escaped line',
    reason: 'a block scalar a line break JSON escapes holds ends with its key\'s line, so the value a key ending its last line leaves the line below is not read',
    pins: [
      [redactSecrets, 'password: |\\n  x api_key=\nhunter2SECRET', `password: |\\n  ${R}\nhunter2SECRET`],
      [drawnRunFile, 'password: |\\n  x api_key=\nhunter2SECRET', `password: |\\n  ${R}\nhunter2SECRET`],
    ],
  },
  {
    rule: 'a box-drawing delimiter inside a `|` cell',
    reason: '`│`, `┃` and `║` delimit cells wherever they stand, so one ends the value in a `|` table\'s cell',
    pins: [[redactSecrets, '| password: | abc│SECRETdef |', `| password: | ${R}│SECRETdef |`]],
  },
  {
    rule: 'argument lists and flag cells beyond a quoted credential flag',
    reason: 'the list and cell rules read a quoted credential flag before a quoted element on its line, or a credential flag alone in its cell, only',
    pins: [
      [redactSecrets, '[\n  \'--token\',\n  \'SECRETabc123\'\n]', '[\n  \'--token\',\n  \'SECRETabc123\'\n]'],
      [redactSecrets, '| -u | bob:SECRETabc123 |', '| -u | bob:SECRETabc123 |'],
      [redactSecrets, 'Command \'[\'curl\', \'-u\', \'bob:SECRET\', \'https://h\']\' returned non-zero exit status 1.', 'Command \'[\'curl\', \'-u\', \'bob:SECRET\', \'https://h\']\' returned non-zero exit status 1.'],
      [redactSecrets, '[b\'--token\', b\'SECRETabc123\']', '[b\'--token\', b\'SECRETabc123\']'],
      [redactSecrets, '[curl, --token, SECRETabc123]', '[curl, --token, SECRETabc123]'],
    ],
  },
  {
    rule: 'a credential flag before a flag a backtick or a quote ends',
    reason: 'a flag is one only before a blank or the line\'s end, so one a quote ends is redacted as the value with the quote: an over-redaction',
    pins: [[drawnRunFile, 'Ran `curl --token -x`', `Ran \`curl --token ${R}`], [redactSecrets, '{"command": "run --token -x"}', `{"command": "run --token ${R}`]],
  },
  {
    rule: 'a scheme glued to its credential by a colon',
    reason: 'a scheme word\'s credential follows a blank, as `Bearer abc…` writes it, so `Bearer:abc…` reads as one word',
    pins: [[redactSecrets, 'Bearer:abcdef0123456789zz', 'Bearer:abcdef0123456789zz']],
  },
  {
    rule: 'a secret written with a backslash escape',
    reason: 'a run file draws what it holds: a Markdown escape is not undone, so `ghp\\_…` holds no token shape and `API\\_KEY` no key',
    pins: [
      [drawnRunFile, 'ghp\\_abcdefghijklmnopqrstuvwxyz0123', 'ghp\\_abcdefghijklmnopqrstuvwxyz0123'],
      [drawnRunFile, 'API\\_KEY=abc123SECRET', 'API\\_KEY=abc123SECRET'],
    ],
  },
  {
    rule: 'a key, its separator or a token spelled with named or numeric character references outside a run file, behind an `&` written as a reference, or outside the decoded set',
    reason: 'only a run file\'s character references are decoded, in one pass, its named ones only from the set of characters redaction reads specially: a check log and other run text draw named, decimal and hexadecimal references as written, a reference whose `&` a run file writes as `&#38;`, as report.ts literal() writes every `&` of model text, or as `&amp;` decodes to the reference as written, and a name outside the set, as `&shy;` or `&ZeroWidthSpace;`, stays as written, so a key, a separator or a token they spell is none',
    pins: [
      [redactSecrets, '&#171;password&#187;: hunter2SECRET', '&#171;password&#187;: hunter2SECRET'],
      [redactedLine, '&#171;password&#187;: hunter2SECRET', '&#171;password&#187;: hunter2SECRET'],
      [redactSecrets, 'ghp&#95;abcdefghijklmnopqrstuvwxyz0123456789', 'ghp&#95;abcdefghijklmnopqrstuvwxyz0123456789'],
      [redactSecrets, '&#112;assword: hunter2SECRET', '&#112;assword: hunter2SECRET'],
      [redactedLine, '&#x70;assword: hunter2SECRET', '&#x70;assword: hunter2SECRET'],
      [redactSecrets, '&laquo;password&raquo;: hunter2SECRET', '&laquo;password&raquo;: hunter2SECRET'],
      [redactedLine, '&laquo;password&raquo;: hunter2SECRET', '&laquo;password&raquo;: hunter2SECRET'],
      [redactSecrets, `ghp&lowbar;${GITHUB_TOKEN_REST}`, `ghp&lowbar;${GITHUB_TOKEN_REST}`],
      [drawnRunFile, '- D1: &#38;laquo;password&#38;raquo;: hunter2SECRET', '- D1: &laquo;password&raquo;: hunter2SECRET'],
      [drawnRunFile, 'ghp&#38;lowbar;abcdefghijklmnopqrstuvwxyz0123', 'ghp&lowbar;abcdefghijklmnopqrstuvwxyz0123'],
      [drawnRunFile, '&amp;laquo;password&amp;raquo;: hunter2SECRET', '&laquo;password&raquo;: hunter2SECRET'],
      [drawnRunFile, 'pass&shy;word: hunter2SECRET', 'pass&shy;word: hunter2SECRET'],
      [drawnRunFile, 'pass&ZeroWidthSpace;word: hunter2SECRET', 'pass&ZeroWidthSpace;word: hunter2SECRET'],
      ...referenceSpelledResidualPins(),
    ],
  },
  {
    rule: 'emphasis, strikethrough or code markers inside a token or a key\'s name',
    reason: 'a run file draws Markdown\'s markers as written, so a marker inside a word ends the token or the key\'s name it splits',
    pins: [
      [drawnRunFile, 'ghp_abc*d*efghijklmnop', 'ghp_abc*d*efghijklmnop'],
      [drawnRunFile, 'ghp_abc`d`efghijklmnop', 'ghp_abc`d`efghijklmnop'],
      [drawnRunFile, 'ghp_abc~~d~~efghijklmnop', 'ghp_abc~~d~~efghijklmnop'],
      [drawnRunFile, 'pass*word*: hunter2', 'pass*word*: hunter2'],
    ],
  },
]

describe('a known residual', () => {
  test('draws each of its texts as pinned', () => {
    for (const { rule, reason, pins } of KNOWN_RESIDUALS) {
      for (const [read, text, drawn] of pins) expect(read(text), `${rule} (${reason}): ${JSON.stringify(text)}`).toBe(drawn)
    }
  })

  test('is named by a rule no other residual shares', () => {
    const rules = KNOWN_RESIDUALS.map(({ rule }) => rule)
    expect(rules.filter((rule, index) => rules.indexOf(rule) !== index)).toEqual([])
  })

  test('is pinned for every rule redact.ts names, in its order, and for no other', () => {
    expect(KNOWN_RESIDUALS.map(({ rule }) => rule)).toEqual([...KNOWN_RESIDUAL_RULES])
  })
})
