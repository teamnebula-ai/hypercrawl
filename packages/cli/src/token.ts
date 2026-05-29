import { loadSecretString } from "./secrets.js";

type Env = Record<string, string | undefined>;

export interface SignInResult {
  idToken: string;
  expiresInSec: number;
}

/**
 * Builds a sign-in function bound to a fetch implementation (injectable for
 * tests; production passes the global fetch). Exchanges an email/password for a
 * Firebase ID token via the Identity Toolkit `signInWithPassword` endpoint.
 *
 * Fails fast with a typed `firebase_signin_failed:` error carrying the upstream
 * reason — never returns an empty token and never logs the password or token.
 */
export function makeSignIn(fetchImpl: typeof fetch) {
  return async function signIn(
    apiKey: string,
    email: string,
    password: string,
  ): Promise<SignInResult> {
    const res = await fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password, returnSecureToken: true }),
      },
    );
    const body = (await res.json().catch(() => ({}))) as {
      idToken?: string;
      expiresIn?: string;
      error?: { message?: string };
    };
    if (!res.ok || !body.idToken) {
      const reason = body.error?.message ?? `HTTP ${res.status}`;
      throw new Error(`firebase_signin_failed: ${reason}`);
    }
    return { idToken: body.idToken, expiresInSec: Number(body.expiresIn ?? "3600") };
  };
}

export interface AuthTokenOpts {
  /** Resolve a secret value by id. Defaults to Secret Manager (loadSecretString). */
  loadSecret?: (secretId: string) => Promise<string>;
  /** Exchange creds for an ID token. Defaults to the live Identity Toolkit call. */
  signIn?: (apiKey: string, email: string, password: string) => Promise<SignInResult>;
}

const SECRET_KEYS = {
  apiKey: "HYPERCRAWL_FIREBASE_API_KEY",
  email: "HYPERCRAWL_AUTH_EMAIL",
  password: "HYPERCRAWL_AUTH_PASSWORD",
} as const;

/**
 * Mint a Firebase ID token for a machine caller. Each credential is read from
 * its env var when set, otherwise from Secret Manager under the same name —
 * so local runs can override with env and the VM/automation reads secrets.
 */
export async function authToken(env: Env, opts: AuthTokenOpts = {}): Promise<SignInResult> {
  const loadSecret = opts.loadSecret ?? ((id: string) => loadSecretString(env, id));
  const signIn = opts.signIn ?? makeSignIn((...args: Parameters<typeof fetch>) => fetch(...args));

  const resolve = async (key: string): Promise<string> => {
    const fromEnv = env[key];
    if (fromEnv && fromEnv.length > 0) return fromEnv;
    return loadSecret(key);
  };

  const [apiKey, email, password] = await Promise.all([
    resolve(SECRET_KEYS.apiKey),
    resolve(SECRET_KEYS.email),
    resolve(SECRET_KEYS.password),
  ]);

  return signIn(apiKey, email, password);
}
