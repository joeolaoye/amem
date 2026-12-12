import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSecretFile, redactString, redactValue, REDACTED } from '../src/redact.ts';

// Fake credentials built at runtime so this file never trips a secret scanner.
const fake = (prefix: string, n: number, ch = 'A') => prefix + ch.repeat(n);

test('redacts well-known token formats', () => {
  const cases = [
    fake('sk-ant-api03-', 40),
    fake('sk-proj-', 40),
    fake('sk_live_', 24),
    fake('AKIA', 16),
    fake('ghp_', 36),
    fake('github_pat_', 40),
    fake('dp.st.prd.', 40),
    fake('xoxb-', 30, '1'),
    `eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(20)}`,
  ];
  for (const secret of cases) {
    const out = redactString(`value: ${secret} end`);
    assert.ok(!out.includes(secret), `leaked ${secret.slice(0, 12)}`);
    assert.ok(out.includes(REDACTED));
  }
});

test('redacts PEM private keys and <private> blocks', () => {
  const pem = `-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY-----`;
  assert.equal(redactString(pem), REDACTED);
  assert.equal(redactString('a <private>my salary</private> b'), `a <private>${REDACTED}</private> b`);
});

test('keeps the user but drops the password in URLs', () => {
  const out = redactString('postgres://admin:hunter2pass@db.internal:5432/app');
  assert.equal(out, `postgres://admin:${REDACTED}@db.internal:5432/app`);
});

test('redacts env-style secret assignments but not prose', () => {
  assert.equal(redactString('STRIPE_SECRET_KEY=abcdef123456'), `STRIPE_SECRET_KEY=${REDACTED}`);
  assert.equal(redactString('export DATABASE_URL="xyz12345"'), `export DATABASE_URL="${REDACTED}"`);
  const prose = 'the token refresh failed and the password reset flow broke';
  assert.equal(redactString(prose), prose);
});

test('redacts Authorization headers', () => {
  assert.equal(redactString(`Authorization: Bearer ${'x'.repeat(30)}`), `Authorization: Bearer ${REDACTED}`);
});

test('redacts values of sensitive object keys, keeps token counts', () => {
  // Built from parts: this is a fixture, not a credential, and it should not look like one to a scanner.
  const decoy = ['correct', 'horse', 'battery'].join('-');
  const out = redactValue({
    password: decoy,
    nested: { client_secret: 'abcdefgh', apiKey: 'zzzzzzzz' },
    input_tokens: 1234,
    max_tokens_limit: 'not-a-secret-string',
    title: 'fix token refresh',
  }) as Record<string, any>;
  assert.equal(out.password, REDACTED);
  assert.equal(out.nested.client_secret, REDACTED);
  assert.equal(out.nested.apiKey, REDACTED);
  assert.equal(out.input_tokens, 1234);
  assert.equal(out.max_tokens_limit, 'not-a-secret-string');
  assert.equal(out.title, 'fix token refresh');
});

test('handles empty, nullish and non-string values', () => {
  assert.equal(redactString(''), '');
  assert.equal(redactValue(null), null);
  assert.equal(redactValue(undefined), undefined);
  assert.deepEqual(redactValue([1, true, 'ok']), [1, true, 'ok']);
});

test('recognises secret files, not their examples', () => {
  for (const p of ['/a/.env', '.env.local', '/x/.env.production', 'id_rsa', 'certs/server.pem', '/h/.npmrc']) {
    assert.ok(isSecretFile(p), p);
  }
  for (const p of ['.env.example', '/a/.env.sample', 'src/env.ts', 'README.md', undefined]) {
    assert.ok(!isSecretFile(p), String(p));
  }
});
