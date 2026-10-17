/** Test-only gates and a passthrough observer; never imported by a runtime entrypoint. */
type Env = Record<string, string | undefined>;
export const CODEX_LIVE_OPT_IN = "HYPERCRAWL_E2E_CODEX";

export function codexLiveEnabled(env: Env): boolean {
  return env[CODEX_LIVE_OPT_IN] === "1";
}

/** Opting in with incomplete/ambiguous routing fails instead of selecting another provider. */
export function codexLiveConfig(env: Env) {
  if (!codexLiveEnabled(env)) throw new Error("Codex live test requires explicit opt-in");
  if (env.HYPERCRAWL_LLM_PROVIDER !== "hermes" || env.HYPERCRAWL_VISION_PROVIDER !== "hermes" ||
      env.HERMES_LLM_API !== "native") throw new Error("Codex live test requires strict native routing");
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"]) {
    if (env[name]) throw new Error("Codex live test refuses alternate provider credentials");
  }
  let url: URL;
  try { url = new URL(env.HERMES_LLM_URL ?? ""); }
  catch { throw new Error("Codex live test requires the configured native URL"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Codex live test refuses an unsafe native URL");
  }
  if (!env.HERMES_LLM_TOKEN) throw new Error("Codex live test requires its configured bearer");
  // Match the production native client's trailing-slash handling, without changing host/path.
  let end = url.href.length;
  while (end > 0 && url.href.charCodeAt(end - 1) === 47) end--;
  const baseUrl = url.href.slice(0, end);
  return { baseUrl, token: env.HERMES_LLM_TOKEN, model: env.HERMES_LLM_MODEL };
}

export interface NativeObservation {
  status: number;
  via: "codex" | null;
  image: boolean;
  authPresent: boolean;
}

interface TransportDiagnostic {
  phase: "fetch" | "response-json";
  errorName: "Error" | "TypeError" | "SyntaxError" | "AbortError" | "TimeoutError" | "OtherError";
  causeCode: string | null;
}

/** Only fixed labels may leave the process; messages, stacks and bodies can contain protected values. */
function transportDiagnostic(phase: TransportDiagnostic["phase"], error: unknown): TransportDiagnostic {
  const names = ["Error", "TypeError", "SyntaxError", "AbortError", "TimeoutError"];
  const codes = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_HANDSHAKE_TIMEOUT",
    "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN"];
  const name = error instanceof Error && names.includes(error.name) ? error.name : "OtherError";
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return { phase, errorName: name as TransportDiagnostic["errorName"],
    causeCode: typeof code === "string" && codes.includes(code) ? code : null };
}

/** Counts BEFORE sending; even protocol repair requests share the same fixed HTTP budget. */
export function observeCodexFetch(options: {
  baseUrl: string;
  image: boolean;
  authorization?: "required" | "absent";
  maxRequests?: number;
  fetchImpl?: typeof fetch;
}) {
  const realFetch = options.fetchImpl ?? globalThis.fetch;
  const recordLive = options.fetchImpl === undefined && codexLiveEnabled(process.env);
  const max = options.maxRequests ?? 4;
  if (!Number.isInteger(max) || max < 1 || max > 4) throw new Error("Invalid live HTTP budget");
  let attempts = 0;
  const observations: NativeObservation[] = [];
  const httpStatuses: number[] = [];
  const diagnostics: TransportDiagnostic[] = [];
  function recordDiagnostic(phase: TransportDiagnostic["phase"], error: unknown) {
    const diagnostic = transportDiagnostic(phase, error);
    diagnostics.push(diagnostic);
    if (recordLive) process.stdout.write(`LIVE_CODEX_HTTP ${JSON.stringify({
      event: "diagnostic", attempt: attempts, ...diagnostic,
    })}\n`);
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    if (typeof input !== "string" || input !== `${options.baseUrl}/llm/generate` || init?.method !== "POST") {
      throw new Error("Codex live test refused an unexpected HTTP destination/method");
    }
    const headers = new Headers(init.headers);
    const authorization = headers.get("authorization");
    const authPresent = headers.has("authorization");
    if ((options.authorization ?? "required") === "absent" ? authPresent :
        !authorization?.startsWith("Bearer ") || !authorization.slice(7).trim()) {
      throw new Error("Codex live test refused an unexpected authorization header");
    }
    let body: Record<string, unknown> | null;
    try { body = JSON.parse(typeof init.body === "string" ? init.body : "null") as Record<string, unknown> | null; }
    catch { throw new Error("Codex live test refused invalid request JSON"); }
    const image = typeof body?.imageB64 === "string" && body.imageB64.length > 0;
    if (!body || typeof body.prompt !== "string" || image !== options.image) {
      throw new Error("Codex live test refused an unexpected native request shape");
    }
    if (attempts >= max) throw new Error("Codex live HTTP request budget exhausted");
    attempts++;
    if (recordLive) process.stdout.write(`LIVE_CODEX_HTTP ${JSON.stringify({
      event: "dispatch", attempt: attempts, image, authPresent,
    })}\n`);
    let response: Response;
    try {
      response = await realFetch(input, {
        ...init, redirect: "error",
        signal: AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(25_000)]),
      });
    } catch (error) { recordDiagnostic("fetch", error); throw error; }
    httpStatuses.push(response.status);
    if (recordLive) process.stdout.write(`LIVE_CODEX_HTTP ${JSON.stringify({
      event: "http-response", attempt: attempts, status: response.status, image, authPresent,
    })}\n`);
    // Inspect a clone; the unmodified real response still goes to the production transport.
    let payload: unknown;
    try { payload = await response.clone().json(); }
    catch (error) {
      recordDiagnostic("response-json", error);
      throw new Error(`Native HTTP ${response.status} returned invalid JSON`);
    }
    const json = payload as { via?: unknown; text?: unknown; error?: unknown } | null;
    const via = json?.via === "codex" ? "codex" : null;
    observations.push({ status: response.status, via, image, authPresent });
    if (recordLive) process.stdout.write(`LIVE_CODEX_HTTP ${JSON.stringify({
      event: "response", attempt: attempts, status: response.status, via, image, authPresent,
    })}\n`);
    if (response.ok) {
      if (via !== "codex" || typeof json?.text !== "string" || !json.text.trim()) {
        throw new Error("Native response did not identify a nonempty Codex result");
      }
    } else if (response.status !== 401 || json?.error !== "unauthorized") {
      throw new Error(`Native HTTP ${response.status} rejected the request`);
    }
    return response;
  };
  return { fetchImpl, observations, httpStatuses, diagnostics, get attempts() { return attempts; } };
}
