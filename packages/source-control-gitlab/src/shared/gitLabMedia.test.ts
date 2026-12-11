import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";
import { gitLabMediaUrl, gitLabUploadApiUrl, parseGitLabUpload } from "./gitLabMedia.ts";

const SECRET = "0d70e9bfe71d17f0653bc448cde3b281";

describe("GitLab uploads", () => {
  it("reads an instance-root upload and a project upload", () => {
    expect(parseGitLabUpload(new URL(`https://gitlab.com/uploads/${SECRET}/shot.png`))).toEqual({
      origin: "https://gitlab.com",
      host: "gitlab.com",
      project: null,
      secret: SECRET,
      rawFileName: "shot.png",
      fileName: "shot.png",
    });
    expect(
      parseGitLabUpload(
        new URL(`https://coding.s-s.city/songsong/suisqp_sis_server/uploads/${SECRET}/shot.png`),
      ),
    ).toMatchObject({
      host: "coding.s-s.city",
      project: "songsong/suisqp_sis_server",
      fileName: "shot.png",
    });
  });

  it("keeps group paths and the port an instance is installed on", () => {
    expect(
      parseGitLabUpload(new URL(`https://git.acme.test:8443/a/b/c/uploads/${SECRET}/a%20b.png`)),
    ).toMatchObject({
      origin: "https://git.acme.test:8443",
      host: "git.acme.test:8443",
      project: "a/b/c",
      fileName: "a b.png",
    });
  });

  it("refuses an encoded name that would reach another path", () => {
    for (const name of ["a%2Fb.png", "..%2F..%2Fx.png", "%2E%2E"]) {
      expect(
        parseGitLabUpload(new URL(`https://gitlab.com/g/p/uploads/${SECRET}/${name}`)),
        name,
      ).toBeNull();
    }
  });

  it("ignores URLs that are not uploads", () => {
    for (const url of [
      `https://gitlab.com/uploads/not-a-secret/shot.png`,
      `https://gitlab.com/uploads/${SECRET}/shot.png/extra`,
      `https://gitlab.com/songsong/suisqp_sis_server/-/raw/main/README.md`,
      `https://gitlab.com/uploads/-/system/user/avatar/42/avatar.png`,
      `ftp://gitlab.com/uploads/${SECRET}/shot.png`,
    ]) {
      expect(parseGitLabUpload(new URL(url)), url).toBeNull();
      expect(gitLabMediaUrl(new URL(url)), url).toBeNull();
    }
  });

  it("asks the project's API for the bytes, not the web route a browser signs into", () => {
    const upload = parseGitLabUpload(
      new URL(`https://coding.s-s.city/songsong/suisqp_sis_server/uploads/${SECRET}/%E6%88%90.png`),
    )!;
    expect(gitLabUploadApiUrl(upload, "songsong/suisqp_sis_server")).toBe(
      `https://coding.s-s.city/api/v4/projects/songsong%2Fsuisqp_sis_server/uploads/${SECRET}/%E6%88%90.png`,
    );
  });

  it("claims uploads for the GitLab host, so the server fetches them with its credential", () => {
    const media = definition.mediaUrl!(new URL(`https://gitlab.com/uploads/${SECRET}/shot.png`));
    expect(media).toEqual({
      fetchUrl: `https://gitlab.com/uploads/${SECRET}/shot.png`,
      fileName: "shot.png",
      kind: "image",
      immutable: true,
    });
  });
});
