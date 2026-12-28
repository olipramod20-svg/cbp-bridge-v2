import { Hono } from 'hono';
import { loadGitHubServerConfig } from '../../server/githubConfig';
import { parseAndValidateCbpPackage } from '../../src/lib/cbp';
import {
  findActiveSession,
  getBundleStatus,
  getUserSettings,
  insertProcessedBundleMetadata,
  listAuthorizedRepositoriesForUser,
  listUserActivity,
  pingDatabase,
  revokeSessionById,
  upsertUserSettings,
} from './db';
import {
  buildSessionCookie,
  clearSessionCookie,
  constantTimeEqual,
  createWorkerRateLimiter,
  CSRF_HEADER_NAME,
  generateOpaqueToken,
  hashSessionToken,
  isOriginAllowed,
  MAX_REQUEST_BYTES,
  parseSessionCookie,
} from './security';
import type { SessionRecord, WorkerEnv } from './types';
import {
  cbpValidateRequestSchema,
  changePlanMetadataSchema,
  userSettingsUpdateSchema,
} from './validation';

const OAUTH_STATE_COOKIE = 'cbp_oauth_state';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

// ---------- Base64 / UTF-8 / GitHub App JWT helpers ----------

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function pemToBytes(pem: string): { bytes: Uint8Array; isPkcs1: boolean } {
  const normalized = pem.replace(/\\n/g, '\n').trim();
  const isPkcs1 = normalized.includes('BEGIN RSA PRIVATE KEY');
  const body = normalized
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { bytes, isPkcs1 };
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return new Uint8Array([length]);
  const parts: number[] = [];
  let n = length;
  while (n > 0) {
    parts.unshift(n & 0xff);
    n >>= 8;
  }
  return new Uint8Array([0x80 | parts.length, ...parts]);
}

function derConcat(tag: number, ...items: Uint8Array[]): Uint8Array {
  const total = items.reduce((sum, arr) => sum + arr.length, 0);
  const len = derLength(total);
  const out = new Uint8Array(1 + len.length + total);
  out[0] = tag;
  out.set(len, 1);
  let offset = 1 + len.length;
  for (const arr of items) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

// Wraps PKCS#1 RSA private key (GitHub default .pem) in PKCS#8 for Web Crypto importKey
function wrapPkcs1InPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const rsaOid = new Uint8Array([
    0x30, 0x0d,
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
  ]);
  const privateKeyOctet = derConcat(0x04, pkcs1);
  return derConcat(0x30, version, rsaOid, privateKeyOctet);
}

async function createGitHubAppJwt(appId: string, privateKeyPem: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const payload = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId.trim() }))
  );
  const signingInput = `${header}.${payload}`;

  const { bytes, isPkcs1 } = pemToBytes(privateKeyPem);
  const pkcs8Bytes = isPkcs1 ? wrapPkcs1InPkcs8(bytes) : bytes;
  const keyBuffer = pkcs8Bytes.slice().buffer as ArrayBuffer;

  const key = await crypto.subtle.importKey(
    'pkcs8',
    keyBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function githubFetch(url: string, token: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/vnd.github+json');
  headers.set('Authorization', `Bearer ${token}`);
  headers.set('User-Agent', 'cbp-bridge-v2');
  headers.set('X-GitHub-Api-Version', '2022-11-28');
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(url, { ...init, headers });
}

async function getInstallationTokenForUser(
  env: WorkerEnv,
  ownerOrUserId: string,
  userId?: string
): Promise<string | null> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY || !env.DB) return null;

  const jwt = await createGitHubAppJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);

  const row = userId
    ? await env.DB.prepare(
        `SELECT installation_id FROM github_installations
         WHERE user_id = ?1 AND status = 'active'
         ORDER BY updated_at DESC LIMIT 1`
      )
        .bind(userId)
        .first<{ installation_id: string }>()
    : await env.DB.prepare(
        `SELECT installation_id FROM github_installations
         WHERE LOWER(account_login) = LOWER(?1) AND status = 'active'
         ORDER BY updated_at DESC LIMIT 1`
      )
        .bind(ownerOrUserId)
        .first<{ installation_id: string }>();

  let installationId = row?.installation_id;

  if (!installationId) {
    const instListRes = await githubFetch('https://api.github.com/app/installations', jwt);
    if (!instListRes.ok) {
  const t = await instListRes.text().catch(() => '');
  throw new Error(`app/installations HTTP ${instListRes.status}: ${t}`);
}
    const installations = (await instListRes.json()) as Array<{
      id: number;
      account?: { login?: string };
    }>;
    const match =
      installations.find(
        (item) => item.account?.login?.toLowerCase() === ownerOrUserId.toLowerCase()
      ) ?? installations[0];
    if (!match) return null;
    installationId = String(match.id);
  }

  const tokenRes = await githubFetch(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    jwt,
    { method: 'POST' }
  );
 if (!tokenRes.ok) {
  const t = await tokenRes.text().catch(() => '');
  throw new Error(`access_tokens HTTP ${tokenRes.status} (inst ${installationId}): ${t}`);
}
  const tokenJson = (await tokenRes.json()) as { token?: string };
  return tokenJson.token ?? null;
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      const v = part.slice(idx + 1).trim();
      try {
        return v ? decodeURIComponent(v) : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function resolveCallbackUrl(env: WorkerEnv, requestUrl: string): string {
  if (env.GITHUB_CALLBACK_URL && env.GITHUB_CALLBACK_URL.trim().length > 0) {
    return env.GITHUB_CALLBACK_URL.trim();
  }
  return `${new URL(requestUrl).origin}/api/github/auth/callback`;
}

function resolveFrontendUrl(env: WorkerEnv, requestUrl: string): string {
  if (env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN.trim().length > 0) {
    return env.ALLOWED_ORIGIN.split(',')[0].trim().replace(/\/+$/, '');
  }
  return new URL(requestUrl).origin;
}

// ---------- Worker App ----------

export interface CreateWorkerAppOptions {
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
}

export function createWorkerApp(options: CreateWorkerAppOptions = {}) {
  const app = new Hono<{ Bindings: WorkerEnv }>();
  const checkRateLimit = createWorkerRateLimiter(
    options.rateLimitMax ?? 120,
    options.rateLimitWindowMs ?? 60_000
  );

  app.use('/api/*', async (c, next) => {
    const env = c.env ?? {};
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('Cache-Control', 'no-store');
    const origin = c.req.header('origin');

    if (origin && !isOriginAllowed(origin, env.ALLOWED_ORIGIN)) {
      return c.json(
        { error: 'ORIGIN_FORBIDDEN', message: 'Request origin is not allowed.' },
        403
      );
    }

    if (origin) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Access-Control-Allow-Credentials', 'true');
      c.header('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      c.header('Vary', 'Origin');
    }

    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }

    const contentLengthHeader = c.req.header('content-length');
    if (contentLengthHeader) {
      const parsedLength = Number(contentLengthHeader);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_REQUEST_BYTES) {
        return c.json(
          { error: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds maximum size.' },
          413
        );
      }
    }

    const clientIp = c.req.header('cf-connecting-ip') ?? 'local';
    const rl = checkRateLimit(`${clientIp}:${c.req.path}`);
    if (!rl.allowed) {
      return c.json(
        { error: 'RATE_LIMITED', message: 'Too many requests. Please retry shortly.' },
        429
      );
    }

    await next();
  });

 app.onError((err, c) => {
  return c.json(
    { error: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Server error' },
    500
  );
});

  async function requireSession(
    c: { env: WorkerEnv; req: { header: (name: string) => string | undefined } }
  ): Promise<{ session: SessionRecord } | { error: Response }> {
    const db = c.env?.DB;
    if (!db) {
      return {
        error: new Response(
          JSON.stringify({
            error: 'DATABASE_NOT_CONFIGURED',
            message: 'D1 database binding is not configured.',
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        ),
      };
    }

    const token = parseSessionCookie(c.req.header('cookie'));
    if (!token) {
      return {
        error: new Response(
          JSON.stringify({
            error: 'UNAUTHORIZED',
            message: 'Authentication required.',
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        ),
      };
    }

    const tokenHash = await hashSessionToken(token);
    const session = await findActiveSession(db, tokenHash);
    if (!session) {
      return {
        error: new Response(
          JSON.stringify({
            error: 'SESSION_EXPIRED',
            message: 'Session is invalid, expired, or revoked.',
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        ),
      };
    }

    return { session };
  }

  function verifyCsrf(
    session: SessionRecord,
    csrfHeader: string | undefined
  ): boolean {
    return constantTimeEqual(session.csrfToken, csrfHeader);
  }

  // 1. Health status
  app.get('/api/health', async (c) => {
    const dbOk = await pingDatabase(c.env?.DB);
    const ghConfig = loadGitHubServerConfig({
      GITHUB_APP_ID: c.env?.GITHUB_APP_ID,
      GITHUB_APP_PRIVATE_KEY: c.env?.GITHUB_APP_PRIVATE_KEY,
      GITHUB_CLIENT_ID: c.env?.GITHUB_CLIENT_ID,
      GITHUB_CLIENT_SECRET: c.env?.GITHUB_CLIENT_SECRET,
      GITHUB_CALLBACK_URL: c.env?.GITHUB_CALLBACK_URL,
      SESSION_SECRET: c.env?.SESSION_SECRET,
      ALLOWED_ORIGIN: c.env?.ALLOWED_ORIGIN,
    });

    return c.json({
      ok: true,
      service: 'cbp-bridge-v2',
      environment: c.env?.ENVIRONMENT ?? 'unknown',
      database: dbOk ? 'connected' : 'not_configured',
      githubConfigured: ghConfig.configured,
      timestamp: new Date().toISOString(),
    });
  });

  // 2. Auth / session status
  app.get('/api/auth/status', async (c) => {
    if (!c.env?.SESSION_SECRET) {
      return c.json({
        configured: false,
        authenticated: false,
        state: 'configuration_required',
        message: 'SESSION_SECRET is not configured on the Worker.',
      });
    }

    if (!c.env?.DB) {
      return c.json({
        configured: false,
        authenticated: false,
        state: 'configuration_required',
        message: 'D1 database binding (DB) is not configured.',
      });
    }

    const token = parseSessionCookie(c.req.header('cookie'));
    if (!token) {
      return c.json({
        configured: true,
        authenticated: false,
        state: 'unauthenticated',
      });
    }

    const session = await findActiveSession(c.env.DB, await hashSessionToken(token));
    if (!session) {
      return c.json({
        configured: true,
        authenticated: false,
        state: 'session_expired',
      });
    }

    return c.json({
      configured: true,
      authenticated: true,
      state: 'authenticated',
      userLogin: session.login,
      expiresAt: session.expiresAt,
      csrfToken: session.csrfToken,
    });
  });

  // 3. Logout & session revocation
  app.post('/api/auth/logout', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    if (!verifyCsrf(auth.session, c.req.header(CSRF_HEADER_NAME))) {
      return c.json({ error: 'CSRF_INVALID', message: 'Invalid CSRF token.' }, 403);
    }

    await revokeSessionById(c.env.DB!, auth.session.id);
    const isProd = c.env?.ENVIRONMENT === 'production';
    c.header('Set-Cookie', clearSessionCookie(isProd));
    return c.json({ ok: true, state: 'logged_out' });
  });

  // 4. GitHub OAuth start
  app.get('/api/github/auth/start', (c) => {
    const clientId = c.env?.GITHUB_CLIENT_ID?.trim();
    if (!clientId) {
      return c.json(
        { error: 'GITHUB_NOT_CONFIGURED', message: 'GITHUB_CLIENT_ID is missing.' },
        503
      );
    }
    const state = generateOpaqueToken(16);
    const callbackUrl = resolveCallbackUrl(c.env, c.req.url);
    const isProd = c.env?.ENVIRONMENT === 'production';

    const stateCookie = [
      `${OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=600',
      ...(isProd ? ['Secure'] : []),
    ].join('; ');

    const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
    authorizeUrl.searchParams.set('client_id', clientId);
    authorizeUrl.searchParams.set('redirect_uri', callbackUrl);
    authorizeUrl.searchParams.set('state', state);

    c.header('Set-Cookie', stateCookie);
    return c.redirect(authorizeUrl.toString(), 302);
  });

  // 5. GitHub OAuth callback
  app.get('/api/github/auth/callback', async (c) => {
    const frontendUrl = resolveFrontendUrl(c.env, c.req.url);
    const code = c.req.query('code');
    const state = c.req.query('state');
    const storedState = parseCookieValue(c.req.header('cookie'), OAUTH_STATE_COOKIE);
    const isProd = c.env?.ENVIRONMENT === 'production';

    const clearStateCookie = [
      `${OAUTH_STATE_COOKIE}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
      ...(isProd ? ['Secure'] : []),
    ].join('; ');

    if (!code || !state || !storedState || !constantTimeEqual(storedState, state)) {
      c.header('Set-Cookie', clearStateCookie);
      return c.redirect(`${frontendUrl}/?github=error&reason=invalid_state`, 302);
    }

    const clientId = c.env?.GITHUB_CLIENT_ID?.trim();
    const clientSecret = c.env?.GITHUB_CLIENT_SECRET?.trim();
    const db = c.env?.DB;
    if (!clientId || !clientSecret || !db) {
      c.header('Set-Cookie', clearStateCookie);
      return c.redirect(`${frontendUrl}/?github=error&reason=server_not_configured`, 302);
    }

    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'cbp-bridge-v2',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: resolveCallbackUrl(c.env, c.req.url),
      }),
    });

    if (!tokenRes.ok) {
      c.header('Set-Cookie', clearStateCookie);
      return c.redirect(`${frontendUrl}/?github=error&reason=token_exchange_failed`, 302);
    }

    const tokenData = (await tokenRes.json()) as { access_token?: string; error?: string };
    if (!tokenData.access_token) {
      c.header('Set-Cookie', clearStateCookie);
      return c.redirect(`${frontendUrl}/?github=error&reason=missing_access_token`, 302);
    }

    const userRes = await githubFetch('https://api.github.com/user', tokenData.access_token);
    if (!userRes.ok) {
      c.header('Set-Cookie', clearStateCookie);
      return c.redirect(`${frontendUrl}/?github=error&reason=user_fetch_failed`, 302);
    }
    const ghUser = (await userRes.json()) as {
      id: number;
      login: string;
      name?: string | null;
    };

    const userId = `usr_${ghUser.id}`;
    const nowIso = new Date().toISOString();

    await db
      .prepare(
        `INSERT INTO users (id, github_user_id, login, display_name, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(github_user_id) DO UPDATE SET
           login = excluded.login,
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`
      )
      .bind(userId, String(ghUser.id), ghUser.login, ghUser.name ?? ghUser.login, nowIso)
      .run();

    const storedUser = await db
      .prepare('SELECT id FROM users WHERE github_user_id = ?1')
      .bind(String(ghUser.id))
      .first<{ id: string }>();
    const activeUserId = storedUser?.id ?? userId;

    try {
      const instRes = await githubFetch(
        'https://api.github.com/user/installations',
        tokenData.access_token
      );
      if (instRes.ok) {
        const instData = (await instRes.json()) as {
          installations?: Array<{
            id: number;
            account?: { login?: string; type?: string };
          }>;
        };
        for (const inst of instData.installations ?? []) {
          const instIdStr = String(inst.id);
          const instRefId = `inst_${instIdStr}`;
          const acctLogin = inst.account?.login ?? ghUser.login;
          const acctType = inst.account?.type ?? 'User';

          await db
            .prepare(
              `INSERT INTO github_installations
               (id, user_id, installation_id, account_login, account_type, status, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6)
               ON CONFLICT(installation_id) DO UPDATE SET
                 user_id = excluded.user_id,
                 account_login = excluded.account_login,
                 status = 'active',
                 updated_at = excluded.updated_at`
            )
            .bind(instRefId, activeUserId, instIdStr, acctLogin, acctType, nowIso)
            .run();

          const storedInst = await db
            .prepare('SELECT id FROM github_installations WHERE installation_id = ?1')
            .bind(instIdStr)
            .first<{ id: string }>();
          const actualInstRefId = storedInst?.id ?? instRefId;

          const reposRes = await githubFetch(
            `https://api.github.com/user/installations/${instIdStr}/repositories?per_page=100`,
            tokenData.access_token
          );
          if (reposRes.ok) {
            const reposData = (await reposRes.json()) as {
              repositories?: Array<{
                id: number;
                name: string;
                full_name: string;
                default_branch?: string;
                owner?: { login?: string };
                permissions?: { push?: boolean };
              }>;
            };
            for (const repo of reposData.repositories ?? []) {
              const repoOwner = repo.owner?.login ?? acctLogin;
              await db
                .prepare(
                  `INSERT INTO authorized_repositories
                   (id, installation_ref_id, github_repo_id, owner, name, full_name, default_branch, can_push)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                   ON CONFLICT(installation_ref_id, full_name) DO UPDATE SET
                     default_branch = excluded.default_branch,
                     can_push = excluded.can_push`
                )
                .bind(
                  `repo_${actualInstRefId}_${repo.id}`,
                  actualInstRefId,
                  repo.id,
                  repoOwner,
                  repo.name,
                  repo.full_name,
                  repo.default_branch ?? 'main',
                  repo.permissions?.push === false ? 0 : 1
                )
                .run();
            }
          }
        }
      }
    } catch {
      // Non-fatal: repos also refresh live on /api/github/repos
    }

    const rawSessionToken = generateOpaqueToken(32);
    const tokenHash = await hashSessionToken(rawSessionToken);
    const csrfToken = generateOpaqueToken(16);
    const sessionId = `ses_${generateOpaqueToken(8)}`;
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();

    await db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`
      )
      .bind(sessionId, activeUserId, tokenHash, csrfToken, expiresAt)
      .run();

    const headers = new Headers();
    headers.append('Set-Cookie', clearStateCookie);
    headers.append('Set-Cookie', buildSessionCookie(rawSessionToken, SESSION_TTL_SECONDS, isProd));
    headers.set('Location', `${frontendUrl}/?github=connected`);
    return new Response(null, { status: 302, headers });
  });

  // 6. GitHub disconnect
  app.post('/api/github/disconnect', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    await revokeSessionById(c.env.DB!, auth.session.id);
    const isProd = c.env?.ENVIRONMENT === 'production';
    c.header('Set-Cookie', clearSessionCookie(isProd));
    return c.json({ ok: true, state: 'not_connected' });
  });

  // 7. GitHub connection status
  app.get('/api/github/status', async (c) => {
    const ghConfig = loadGitHubServerConfig({
      GITHUB_APP_ID: c.env?.GITHUB_APP_ID,
      GITHUB_APP_PRIVATE_KEY: c.env?.GITHUB_APP_PRIVATE_KEY,
      GITHUB_CLIENT_ID: c.env?.GITHUB_CLIENT_ID,
      GITHUB_CLIENT_SECRET: c.env?.GITHUB_CLIENT_SECRET,
      GITHUB_CALLBACK_URL: c.env?.GITHUB_CALLBACK_URL,
      SESSION_SECRET: c.env?.SESSION_SECRET,
      ALLOWED_ORIGIN: c.env?.ALLOWED_ORIGIN,
    });

    if (!ghConfig.configured) {
      return c.json({
        configured: false,
        connected: false,
        state: 'configuration_required',
        missingEnvVars: ghConfig.missingEnvVars,
        message: 'GitHub App credentials are not configured on the Worker yet.',
      });
    }

    const token = parseSessionCookie(c.req.header('cookie'));
    if (!token || !c.env?.DB) {
      return c.json({
        configured: true,
        connected: false,
        state: 'not_connected',
      });
    }

    const session = await findActiveSession(c.env.DB, await hashSessionToken(token));
    if (!session) {
      return c.json({
        configured: true,
        connected: false,
        state: 'not_connected',
      });
    }

    return c.json({
      configured: true,
      connected: true,
      state: 'connected',
      accountLogin: session.login,
    });
  });

  // 8. Authorized repositories (live refresh + D1 cache fallback)
  app.get('/api/github/repos', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    try {
      const instToken = await getInstallationTokenForUser(
        c.env,
        auth.session.login,
        auth.session.userId
      );
      if (instToken) {
        const res = await githubFetch(
          'https://api.github.com/installation/repositories?per_page=100',
          instToken
        );
        if (res.ok) {
          const data = (await res.json()) as {
            repositories?: Array<{
              id: number;
              name: string;
              full_name: string;
              private: boolean;
              default_branch?: string;
              owner?: { login?: string };
              permissions?: { pull?: boolean; push?: boolean };
            }>;
          };
          const repositories = (data.repositories ?? []).map((repo) => ({
            id: repo.id,
            owner: repo.owner?.login ?? auth.session.login,
            name: repo.name,
            fullName: repo.full_name,
            defaultBranch: repo.default_branch ?? 'main',
            private: Boolean(repo.private),
            permissions: {
              pull: repo.permissions?.pull ?? true,
              push: repo.permissions?.push ?? true,
            },
          }));
          return c.json({ repositories });
        }
      }
    } catch {
      // Fallback to D1 cache
    }

    const repositories = await listAuthorizedRepositoriesForUser(
      c.env.DB!,
      auth.session.userId
    );
    return c.json({ repositories });
  });

  // 9. Branch listing
  app.get('/api/github/repos/:owner/:repo/branches', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    const owner = c.req.param('owner');
    const repo = c.req.param('repo');

    const instToken = await getInstallationTokenForUser(c.env, owner, auth.session.userId);
    if (!instToken) {
      return c.json(
        { error: 'GITHUB_INSTALL_TOKEN_FAILED', message: 'Could not obtain GitHub installation token.' },
        502
      );
    }

    const repoMetaRes = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      instToken
    );
    const repoMeta = repoMetaRes.ok
      ? ((await repoMetaRes.json()) as { default_branch?: string })
      : { default_branch: 'main' };
    const defaultBranch = repoMeta.default_branch ?? 'main';

    const branchesRes = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`,
      instToken
    );
    if (!branchesRes.ok) {
      return c.json({ error: 'GITHUB_BRANCHES_FAILED', message: 'Unable to fetch branches.' }, 502);
    }

    const rawBranches = (await branchesRes.json()) as Array<{
      name: string;
      commit?: { sha?: string };
      protected?: boolean;
    }>;

    const branches = rawBranches.map((b) => ({
      name: b.name,
      sha: b.commit?.sha ?? '',
      isDefault: b.name === defaultBranch,
      protected: Boolean(b.protected),
    }));

    return c.json({ branches });
  });

  // 10. Commit approved CBP changes to GitHub
  app.post('/api/github/commit', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    const body = (await c.req.json().catch(() => null)) as {
      repository?: string;
      branch?: string;
      bundleId?: string;
      projectId?: string;
      projectName?: string;
      explicitUserConfirmed?: boolean;
      commitMessage?: string;
      files?: Array<{
        path: string;
        operation: string;
        preparedContent?: string;
      }>;
    } | null;

    if (!body || !body.repository || !body.branch || !body.bundleId || !body.files?.length) {
      return c.json(
        {
          ok: false,
          repository: body?.repository ?? '',
          branch: body?.branch ?? '',
          bundleId: body?.bundleId ?? '',
          commitMessage: '',
          fileResults: [],
          errorCode: 'INVALID_REQUEST',
          errorMessage: 'Missing required commit fields.',
        },
        400
      );
    }

    if (!body.explicitUserConfirmed) {
      return c.json(
        {
          ok: false,
          repository: body.repository,
          branch: body.branch,
          bundleId: body.bundleId,
          commitMessage: '',
          fileResults: [],
          errorCode: 'CONFIRMATION_REQUIRED',
          errorMessage: 'Explicit user confirmation is required before committing.',
        },
        403
      );
    }

    const [owner, repo] = body.repository.split('/');
    if (!owner || !repo) {
      return c.json(
        {
          ok: false,
          repository: body.repository,
          branch: body.branch,
          bundleId: body.bundleId,
          commitMessage: '',
          fileResults: [],
          errorCode: 'INVALID_REPOSITORY',
          errorMessage: 'Repository must be in owner/repo format.',
        },
        400
      );
    }

    const instToken = await getInstallationTokenForUser(c.env, owner, auth.session.userId);
    if (!instToken) {
      return c.json(
        {
          ok: false,
          repository: body.repository,
          branch: body.branch,
          bundleId: body.bundleId,
          commitMessage: '',
          fileResults: [],
          errorCode: 'GITHUB_INSTALL_TOKEN_FAILED',
          errorMessage: 'Could not obtain GitHub installation token.',
        },
        502
      );
    }

    const commitMessage =
      body.commitMessage?.trim() ||
      `CBP Bridge v2: ${body.projectName ?? body.repository} (${body.bundleId})`;

    const fileResults: Array<{
      path: string;
      operation: string;
      status: 'SUCCESS' | 'FAILED' | 'CONFLICT' | 'SKIPPED';
      sha?: string;
      commitUrl?: string;
      message: string;
    }> = [];

    let lastCommitSha: string | undefined;
    let lastCommitUrl: string | undefined;

    for (const file of body.files) {
      const encodedPath = file.path
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      const contentsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;

      let existingSha: string | undefined;
      const getRes = await githubFetch(
        `${contentsUrl}?ref=${encodeURIComponent(body.branch)}`,
        instToken
      );
      if (getRes.ok) {
        const meta = (await getRes.json()) as { sha?: string };
        existingSha = meta.sha;
      }

      if (file.operation === 'DELETE') {
        if (!existingSha) {
          fileResults.push({
            path: file.path,
            operation: file.operation,
            status: 'SKIPPED',
            message: 'File did not exist on target branch.',
          });
          continue;
        }
        const delRes = await githubFetch(contentsUrl, instToken, {
          method: 'DELETE',
          body: JSON.stringify({
            message: commitMessage,
            sha: existingSha,
            branch: body.branch,
          }),
        });
        if (!delRes.ok) {
          const errText = await delRes.text().catch(() => '');
          fileResults.push({
            path: file.path,
            operation: file.operation,
            status: 'FAILED',
            message: errText || `Delete failed (HTTP ${delRes.status}).`,
          });
          continue;
        }
        const delData = (await delRes.json()) as { commit?: { sha?: string; html_url?: string } };
        lastCommitSha = delData.commit?.sha ?? lastCommitSha;
        lastCommitUrl = delData.commit?.html_url ?? lastCommitUrl;
        fileResults.push({
          path: file.path,
          operation: file.operation,
          status: 'SUCCESS',
          commitUrl: delData.commit?.html_url,
          message: 'Deleted successfully.',
        });
        continue;
      }

      const contentText = file.preparedContent ?? '';
      const putBody: Record<string, string> = {
        message: commitMessage,
        content: utf8ToBase64(contentText),
        branch: body.branch,
      };
      if (existingSha) putBody.sha = existingSha;

      const putRes = await githubFetch(contentsUrl, instToken, {
        method: 'PUT',
        body: JSON.stringify(putBody),
      });

      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => '');
        fileResults.push({
          path: file.path,
          operation: file.operation,
          status: 'FAILED',
          message: errText || `Commit failed (HTTP ${putRes.status}).`,
        });
        continue;
      }

      const putData = (await putRes.json()) as {
        content?: { sha?: string };
        commit?: { sha?: string; html_url?: string };
      };
      lastCommitSha = putData.commit?.sha ?? lastCommitSha;
      lastCommitUrl = putData.commit?.html_url ?? lastCommitUrl;
      fileResults.push({
        path: file.path,
        operation: file.operation,
        status: 'SUCCESS',
        sha: putData.content?.sha,
        commitUrl: putData.commit?.html_url,
        message: `${file.operation} committed.`,
      });
    }

    const anyFailed = fileResults.some((r) => r.status === 'FAILED');

    if (c.env?.DB) {
      try {
        await c.env.DB.prepare(
          `INSERT INTO activity_records
           (id, user_id, bundle_id, project_name, repository, branch, file_count, publish_requested, status, commit_url, summary)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10)`
        )
          .bind(
            `act_${generateOpaqueToken(8)}`,
            auth.session.userId,
            body.bundleId,
            body.projectName ?? body.repository,
            body.repository,
            body.branch,
            body.files.length,
            anyFailed ? 'FAILED' : 'SUCCESS',
            lastCommitUrl ?? null,
            commitMessage
          )
          .run();
      } catch {
        // Non-fatal
      }
    }

    return c.json({
      ok: !anyFailed,
      repository: body.repository,
      branch: body.branch,
      bundleId: body.bundleId,
      commitSha: lastCommitSha,
      commitUrl: lastCommitUrl,
      commitMessage,
      fileResults,
    });
  });

  // 11. CBP package validation
  app.post('/api/cbp/validate', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsedBody = cbpValidateRequestSchema.safeParse(body);
    if (!parsedBody.success) {
      return c.json(
        {
          ok: false,
          error: 'INVALID_REQUEST',
          message: parsedBody.error.issues[0]?.message ?? 'Invalid request body.',
        },
        400
      );
    }

    const result = parseAndValidateCbpPackage(parsedBody.data.rawPackage);
    if (!result.ok) {
      return c.json({ ok: false, errors: result.errors }, 422);
    }

    return c.json({
      ok: true,
      metadata: {
        protocol: result.package.protocol,
        protocolVersion: result.package.protocolVersion,
        bundleId: result.package.bundleId,
        projectId: result.package.projectId,
        projectName: result.package.projectName,
        repository: result.package.repository,
        branch: result.package.branch,
        publish: result.package.publish,
        fileCount: result.package.files.length,
        files: result.package.files.map((f) => ({
          path: f.path,
          operation: f.operation,
          contentBytes: f.contentBytes,
        })),
      },
    });
  });

  // 12. Change-plan metadata & bundle idempotency
  app.post('/api/plans/metadata', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    if (!verifyCsrf(auth.session, c.req.header(CSRF_HEADER_NAME))) {
      return c.json({ error: 'CSRF_INVALID', message: 'Invalid CSRF token.' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = changePlanMetadataSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'INVALID_REQUEST',
          message: parsed.error.issues[0]?.message ?? 'Invalid plan metadata.',
        },
        400
      );
    }

    const existing = await getBundleStatus(
      c.env.DB!,
      auth.session.userId,
      parsed.data.bundleId
    );
    if (existing) {
      return c.json(
        {
          error: 'DUPLICATE_BUNDLE',
          message: `Bundle "${parsed.data.bundleId}" has already been recorded.`,
          existing,
        },
        409
      );
    }

    const id = `bnd-${generateOpaqueToken(8)}`;
    await insertProcessedBundleMetadata(c.env.DB!, {
      id,
      userId: auth.session.userId,
      ...parsed.data,
    });

    return c.json({ ok: true, id, bundleId: parsed.data.bundleId }, 201);
  });

  // 13. Push operation status
  app.get('/api/push/status/:bundleId', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    const status = await getBundleStatus(
      c.env.DB!,
      auth.session.userId,
      c.req.param('bundleId')
    );
    if (!status) {
      return c.json({ error: 'NOT_FOUND', message: 'Bundle not found.' }, 404);
    }
    return c.json({ ok: true, status });
  });

  // 14. Activity history
  app.get('/api/activity', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    const activity = await listUserActivity(c.env.DB!, auth.session.userId);
    return c.json({ activity });
  });

  // 15. User settings
  app.get('/api/settings', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    const settings = await getUserSettings(c.env.DB!, auth.session.userId);
    return c.json({ settings });
  });

  app.put('/api/settings', async (c) => {
    const auth = await requireSession(c);
    if ('error' in auth) return auth.error;

    if (!verifyCsrf(auth.session, c.req.header(CSRF_HEADER_NAME))) {
      return c.json({ error: 'CSRF_INVALID', message: 'Invalid CSRF token.' }, 403);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = userSettingsUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          error: 'INVALID_REQUEST',
          message: parsed.error.issues[0]?.message ?? 'Invalid settings payload.',
        },
        400
      );
    }

    const updated = await upsertUserSettings(
      c.env.DB!,
      auth.session.userId,
      parsed.data
    );
    return c.json({ ok: true, settings: updated });
  });

  return app;
}

const app = createWorkerApp();
export default app;
