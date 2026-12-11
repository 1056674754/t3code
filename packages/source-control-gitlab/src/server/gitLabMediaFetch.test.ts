import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as GitLabToken from "./GitLabToken.ts";
import * as GitLabMediaFetch from "./gitLabMediaFetch.ts";

const SECRET = "0d70e9bfe71d17f0653bc448cde3b281";
const TOKEN = "glpat-abcdefghijklmnop1234";

const makeHarness = (
  request: HttpClient.HttpClient,
  getToken: (host: string, cwd: string) => Effect.Effect<string | null> = () =>
    Effect.succeed(TOKEN),
) =>
  GitLabMediaFetch.make.pipe(
    Effect.provide(
      Layer.merge(
        Layer.mock(GitLabToken.GitLabToken)({ get: getToken }),
        Layer.succeed(HttpClient.HttpClient, request),
      ),
    ),
  );

describe("GitLabMediaFetch", () => {
  it.effect("fetches an instance-root upload through the project API with glab's token", () => {
    const requests: Array<{ url: string; token?: string }> = [];
    return Effect.gen(function* () {
      const fetchMedia = yield* makeHarness(
        HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push({
              url: request.url,
              ...(request.headers["private-token"]
                ? { token: request.headers["private-token"] }
                : {}),
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(new Uint8Array([1, 2, 3]), {
                headers: { "content-type": "application/octet-stream" },
              }),
            );
          }),
        ),
      );
      const response = yield* fetchMedia({
        url: `https://coding.s-s.city/uploads/${SECRET}/%E6%88%90.png`,
        headers: {},
        repository: "songsong/suisqp_sis_server",
        cwd: "/tmp",
      });
      expect(response?.status).toBe(200);
      expect(requests).toEqual([
        {
          url: `https://coding.s-s.city/api/v4/projects/songsong%2Fsuisqp_sis_server/uploads/${SECRET}/%E6%88%90.png`,
          token: TOKEN,
        },
      ]);
    });
  });

  it.effect("uses the project a project-qualified upload names", () => {
    const urls: string[] = [];
    return Effect.gen(function* () {
      const fetchMedia = yield* makeHarness(
        HttpClient.make((request) =>
          Effect.sync(() => {
            urls.push(request.url);
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { headers: { "content-type": "image/png" } }),
            );
          }),
        ),
      );
      yield* fetchMedia({
        url: `https://git.acme.test/team/web/uploads/${SECRET}/shot.png`,
        headers: {},
        cwd: "/tmp",
      });
      expect(urls).toEqual([
        `https://git.acme.test/api/v4/projects/team%2Fweb/uploads/${SECRET}/shot.png`,
      ]);
    });
  });

  it.effect("keeps the token off a host a redirect hands the bytes to", () => {
    const seen: Array<{ host: string; token?: string }> = [];
    return Effect.gen(function* () {
      const fetchMedia = yield* makeHarness(
        HttpClient.make((request) =>
          Effect.sync(() => {
            const host = new URL(request.url).host;
            seen.push({
              host,
              ...(request.headers["private-token"]
                ? { token: request.headers["private-token"] }
                : {}),
            });
            return host === "git.acme.test"
              ? HttpClientResponse.fromWeb(
                  request,
                  new Response(null, {
                    status: 302,
                    headers: { location: `https://objects.example.com/${SECRET}.png` },
                  }),
                )
              : HttpClientResponse.fromWeb(
                  request,
                  new Response(null, { headers: { "content-type": "image/png" } }),
                );
          }),
        ),
      );
      const response = yield* fetchMedia({
        url: `https://git.acme.test/uploads/${SECRET}/shot.png`,
        headers: {},
        repository: "acme/web",
        cwd: "/tmp",
      });
      expect(response?.status).toBe(200);
      expect(seen).toEqual([
        { host: "git.acme.test", token: TOKEN },
        { host: "objects.example.com" },
      ]);
    });
  });

  it.effect("refuses an upload with no project to read it through", () => {
    return Effect.gen(function* () {
      let fetched = 0;
      const fetchMedia = yield* makeHarness(
        HttpClient.make((request) =>
          Effect.sync(() => {
            fetched += 1;
            return HttpClientResponse.fromWeb(request, new Response(null));
          }),
        ),
      );
      expect(
        yield* fetchMedia({
          url: `https://git.acme.test/uploads/${SECRET}/shot.png`,
          headers: {},
          cwd: "/tmp",
        }),
      ).toBeNull();
      expect(fetched).toBe(0);
    });
  });
});
