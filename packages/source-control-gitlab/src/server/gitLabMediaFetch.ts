import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import * as NodeProcess from "node:process";

import {
  GITLAB_PROJECT_PATH,
  gitLabUploadApiUrl,
  parseGitLabUpload,
} from "../shared/gitLabMedia.ts";

import * as GitLabToken from "./GitLabToken.ts";

const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };

/**
 * A GitLab upload is served to a session cookie at `/uploads/...`, and to a token only through
 * the project's API. The token belongs to the host the upload is on; a redirect that leaves it
 * (such as one to object storage) gets no credential.
 */
export const make = Effect.gen(function* () {
  const tokens = yield* GitLabToken.GitLabToken;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);

  const fetchFollowingRedirects = Effect.fnUntraced(function* (
    url: string,
    headers: Readonly<Record<string, string>>,
    credential: string | null,
  ) {
    const credentialHost = URL.parse(url)?.host ?? null;
    let target = url;
    for (let hop = 0; ; hop += 1) {
      const sendsCredential =
        credential !== null &&
        credentialHost !== null &&
        URL.parse(target)?.host === credentialHost;
      const response: HttpClientResponse.HttpClientResponse = yield* httpClient
        .execute(
          HttpClientRequest.get(target).pipe(
            HttpClientRequest.setHeaders({
              ...headers,
              // The bytes are streamed straight through, so never let an encoding layer in.
              "accept-encoding": "identity",
              ...(sendsCredential ? { "private-token": credential } : {}),
            }),
          ),
        )
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT));
      const location = response.headers.location;
      if (response.status === 304 || response.status < 300 || response.status >= 400) {
        return response;
      }
      if (!location || hop >= MAX_REDIRECTS) return null;
      const next = URL.parse(location, target);
      if (next === null || next.protocol !== "https:" || next.username || next.password) {
        return null;
      }
      target = next.toString();
    }
  });

  return Effect.fn("GitLabMediaFetch.fetchMedia")(function* (request: SourceControlMediaRequest) {
    const target = URL.parse(request.url);
    if (target === null) return null;
    const upload = parseGitLabUpload(target);
    if (upload === null) return null;
    const project = upload.project ?? request.repository;
    if (project === undefined || !GITLAB_PROJECT_PATH.test(project)) return null;
    // Public instances serve uploads without one; a private one needs the token glab holds.
    const credential = yield* tokens.get(upload.host, request.cwd ?? NodeProcess.cwd());
    return yield* fetchFollowingRedirects(
      gitLabUploadApiUrl(upload, project),
      request.headers,
      credential,
    );
  });
});
