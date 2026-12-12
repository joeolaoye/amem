// Secret stripping, run on every hook payload before it reaches disk.
// Errs on the side of redacting: a lost token string costs nothing, a stored one costs a lot.

export const REDACTED = '[REDACTED]';

type Rule = { name: string; re: RegExp; replace: string | ((...m: string[]) => string) };

const RULES: Rule[] = [
  { name: 'private-block', re: /<private>[\s\S]*?<\/private>/gi, replace: `<private>${REDACTED}</private>` },
  { name: 'pem', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replace: REDACTED },
  { name: 'anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g, replace: REDACTED },
  { name: 'openai', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, replace: REDACTED },
  { name: 'stripe', re: /\b(?:sk|rk|whsec)_(?:live|test)_[A-Za-z0-9]{10,}/g, replace: REDACTED },
  { name: 'aws-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: REDACTED },
  { name: 'github', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, replace: REDACTED },
  { name: 'doppler', re: /\bdp\.(?:st|pt|ct|sa|scim|audit)\.[A-Za-z0-9._-]{20,}/g, replace: REDACTED },
  { name: 'slack', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: REDACTED },
  { name: 'google-api', re: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: REDACTED },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: REDACTED },
  { name: 'bearer', re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, replace: (_m, scheme) => `${scheme} ${REDACTED}` },
  // scheme://user:password@host  (database URLs, git remotes with tokens)
  {
    name: 'url-credentials',
    re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):([^\s@/]+)@/gi,
    replace: (_m, prefix) => `${prefix}:${REDACTED}@`,
  },
  // ENV_STYLE_SECRET=value / ENV_STYLE_SECRET: value (upper-case names only, so prose survives)
  {
    name: 'env-assignment',
    re: /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?|DATABASE_URL|DSN)[A-Z0-9_]*)(\s*[=:]\s*)(["']?)([^\s"'`]{6,})\3/g,
    replace: (_m, name, sep, quote) => `${name}${sep}${quote}${REDACTED}${quote}`,
  },
  // "password": "value" inside JSON text that was not parsed as an object
  {
    name: 'json-secret-field',
    re: /("(?:[a-z_]*?)(?:password|passwd|secret|token|api_?key|apikey|private_?key|client_?secret|access_?key)"\s*:\s*")([^"]{6,})(")/gi,
    replace: (_m, head, _v, tail) => `${head}${REDACTED}${tail}`,
  },
];

const SENSITIVE_KEY = /(?:^|_|-)(?:password|passwd|secret|token|api_?key|apikey|private_?key|client_?secret|access_?key|credentials?|authorization|cookie)$/i;

// Keys whose names say "token" but hold counts or flags, not secrets.
const SAFE_KEY = /(?:^|_)(?:max_)?(?:tokens?_(?:count|used|usage|limit|budget)|input_tokens|output_tokens|cache_\w*tokens)$/i;

export function redactString(s: string): string {
  let out = s;
  for (const rule of RULES) {
    out = out.replace(rule.re, rule.replace as (...a: string[]) => string);
  }
  return out;
}

export function redactValue(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key && SENSITIVE_KEY.test(key) && !SAFE_KEY.test(key) && value.length >= 6) return REDACTED;
    return redactString(value);
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValue(v, k);
    return out;
  }
  return value;
}

// Files whose contents are never stored, whatever they look like.
const SECRET_FILE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[\w.-]+)?|\.npmrc|\.pypirc|\.netrc|credentials(?:\.json)?|id_(?:rsa|ed25519|ecdsa)|[^/]+\.(?:pem|key|p12|pfx|keystore|jks))$/i;

export function isSecretFile(path: string | undefined): boolean {
  return !!path && SECRET_FILE.test(path);
}
