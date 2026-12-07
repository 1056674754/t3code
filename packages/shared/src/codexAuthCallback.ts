// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Native loopback helper uses a bounded Node listener with AbortController cleanup.
import * as Schema from "effect/Schema";
import * as NodeHttp from "node:http";
import { codexAuthorizationRequest, codexCallbackUrl } from "@t3tools/shared/codexAuthHandoff";
import { oauthCallbackUrl } from "@t3tools/shared/oauthCallback";

export class CodexAuthCallbackError extends Schema.TaggedError<CodexAuthCallbackError>()(
  "CodexAuthCallbackError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

interface LoopbackAuthorizationRequest {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly requestedPort: number;
  readonly validateCallback: (value: string, redirectUri: string, state: string) => URL;
}

function parseLoopbackAuthorizationRequest(
  value: string,
  codexOnly: boolean,
): LoopbackAuthorizationRequest {
  if (codexOnly) {
    const request = codexAuthorizationRequest(value);
    return {
      ...request,
      requestedPort: Number(new URL(request.redirectUri).port),
      validateCallback: codexCallbackUrl,
    };
  }
  const url = new URL(value);
  if (url.origin === "https://auth.openai.com" && url.pathname === "/api/accounts/authorize") {
    const request = codexAuthorizationRequest(value);
    return {
      ...request,
      requestedPort: Number(new URL(request.redirectUri).port),
      validateCallback: codexCallbackUrl,
    };
  }
  if (
    value.length > 16_384 ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error("Invalid provider sign-in request.");
  }
  const single = (key: string) => {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || !values[0]) throw new Error("Invalid provider sign-in request.");
    return values[0];
  };
  const state = single("state");
  const redirectUri = single("redirect_uri");
  const redirect = new URL(redirectUri);
  const requestedPort = redirect.port === "" ? 0 : Number(redirect.port);
  if (
    single("response_type") !== "code" ||
    state.length > 512 ||
    /\s/.test(state) ||
    redirect.protocol !== "http:" ||
    (redirect.hostname !== "127.0.0.1" && redirect.hostname !== "localhost") ||
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65_535 ||
    redirect.username ||
    redirect.password ||
    redirect.hash
  ) {
    throw new Error("Invalid provider sign-in request.");
  }
  return {
    authorizationUrl: url.toString(),
    redirectUri,
    state,
    requestedPort,
    validateCallback: oauthCallbackUrl,
  };
}

const listeners = new Map<string, AbortController>();

export function cancelCodexAuthCallback(authorizationUrl: string) {
  const { state } = codexAuthorizationRequest(authorizationUrl);
  listeners.get(state)?.abort();
}

export function cancelProviderAuthCallback(authorizationUrl: string) {
  const { state } = parseLoopbackAuthorizationRequest(authorizationUrl, false);
  listeners.get(state)?.abort();
}

async function receiveLoopbackAuthCallback(
  request: LoopbackAuthorizationRequest,
  openBrowser: (url: string) => Promise<boolean>,
  destination?: (callbackUrl: string) => string,
  signal?: AbortSignal,
) {
  if (listeners.has(request.state))
    throw new Error("This sign-in is already open on this computer.");
  const abort = new AbortController();
  const interrupted = () => abort.abort();
  signal?.addEventListener("abort", interrupted, { once: true });
  listeners.set(request.state, abort);
  const callback = Promise.withResolvers<string>();
  // Keep early open/bind failures from leaving an unobserved rejection behind.
  void callback.promise.catch(() => undefined);
  let boundRedirectUri = request.redirectUri;
  const server = NodeHttp.createServer((incoming, response) => {
    try {
      if (incoming.method !== "GET") throw new Error("method");
      const url = request
        .validateCallback(
          new URL(incoming.url ?? "/", boundRedirectUri).toString(),
          boundRedirectUri,
          request.state,
        )
        .toString();
      const returnUrl = destination?.(url);
      response.setHeader("cache-control", "no-store");
      response.setHeader("referrer-policy", "no-referrer");
      response.setHeader("x-content-type-options", "nosniff");
      if (returnUrl) {
        response.writeHead(303, { location: returnUrl }).end();
      } else {
        response.setHeader(
          "content-security-policy",
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        );
        response
          .writeHead(200, { "content-type": "text/html; charset=utf-8" })
          .end(
            '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>T3 Code</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:360px;padding:32px}h1{font-size:24px}p{line-height:1.6;opacity:.7}</style></head><body><main><h1>Return to T3 Code</h1><p>Your sign-in response has been received. T3 Code is finishing the connection. You can close this tab.</p></main></body></html>',
          );
      }
      callback.resolve(url);
    } catch {
      response.writeHead(400).end("This response does not belong to the active sign-in.");
    }
  });
  const cancelled = () => callback.reject(new Error("Sign-in cancelled on this computer."));
  abort.signal.addEventListener("abort", cancelled, { once: true });
  const timer = setTimeout(
    () => callback.reject(new Error("Sign-in expired. Try again.")),
    300_000,
  );
  timer.unref();
  try {
    if (signal?.aborted) throw new Error("Sign-in cancelled on this computer.");
    const listenPort = request.requestedPort > 0 ? request.requestedPort : 0;
    await new Promise<void>((resolve, reject) => {
      server.once("error", () =>
        reject(
          new Error(
            "The sign-in callback port is in use on this computer. Close the other sign-in and try again, or paste the redirect URL in T3 Code.",
          ),
        ),
      );
      server.listen(listenPort, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Could not bind the local sign-in callback listener.");
    }
    let browserUrl = request.authorizationUrl;
    if (listenPort === 0) {
      const updatedRedirect = new URL(request.redirectUri);
      updatedRedirect.port = String(address.port);
      boundRedirectUri = updatedRedirect.toString();
      const updatedAuthorization = new URL(request.authorizationUrl);
      updatedAuthorization.searchParams.set("redirect_uri", boundRedirectUri);
      browserUrl = updatedAuthorization.toString();
    }
    if (abort.signal.aborted) throw new Error("Sign-in cancelled on this computer.");
    const opened = await Promise.race([openBrowser(browserUrl), callback.promise]);
    if (!opened) throw new Error("Could not open your sign-in browser.");
    return await callback.promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", interrupted);
    abort.signal.removeEventListener("abort", cancelled);
    listeners.delete(request.state);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Receive an authorization code locally. Credentials and PKCE stay on the target environment. */
export async function receiveCodexAuthCallback(
  authorizationUrl: string,
  openBrowser: (url: string) => Promise<boolean>,
  destination?: (callbackUrl: string) => string,
  signal?: AbortSignal,
) {
  return receiveLoopbackAuthCallback(
    parseLoopbackAuthorizationRequest(authorizationUrl, true),
    openBrowser,
    destination,
    signal,
  );
}

/** Receive a loopback OAuth callback locally for any supported provider sign-in URL. */
export async function receiveProviderAuthCallback(
  authorizationUrl: string,
  openBrowser: (url: string) => Promise<boolean>,
  destination?: (callbackUrl: string) => string,
  signal?: AbortSignal,
) {
  return receiveLoopbackAuthCallback(
    parseLoopbackAuthorizationRequest(authorizationUrl, false),
    openBrowser,
    destination,
    signal,
  );
}
