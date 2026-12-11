import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

const TOKEN_TTL_MS = 5 * 60_000;
const MISSING_TTL_MS = 10_000;
/** Tokens are long, and a shorter read is glab's "not configured" rather than a credential. */
const TOKEN_PATTERN = /^[\w.-]{20,}$/u;

/**
 * The token `glab` signs in to a host with, read from glab itself so T3 uses the same account the
 * CLI does, including one kept in the OS keyring. Null when glab has no token for the host.
 */
export class GitLabToken extends Context.Service<
  GitLabToken,
  {
    readonly get: (host: string, cwd: string) => Effect.Effect<string | null>;
  }
>()("@t3tools/source-control-gitlab/server/GitLabToken") {}

export const make = Effect.gen(function* () {
  const { process } = yield* SourceControlHost.SourceControlHost;
  const cache = new Map<string, { readonly at: number; readonly token: string | null }>();

  const read = Effect.fnUntraced(function* (host: string, cwd: string) {
    const result = yield* process
      .run({
        operation: "GitLabToken.read",
        command: "glab",
        args: ["config", "get", "token", "--host", host],
        cwd,
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (result === null || result.exitCode !== 0) return null;
    const token = result.stdout.trim();
    return TOKEN_PATTERN.test(token) ? token : null;
  });

  return GitLabToken.of({
    get: Effect.fn("GitLabToken.get")(function* (host: string, cwd: string) {
      const key = host.toLowerCase();
      const now = yield* Clock.currentTimeMillis;
      const cached = cache.get(key);
      if (
        cached !== undefined &&
        now - cached.at < (cached.token === null ? MISSING_TTL_MS : TOKEN_TTL_MS)
      ) {
        return cached.token;
      }
      const token = yield* read(key, cwd);
      cache.set(key, { at: now, token });
      return token;
    }),
  });
});
