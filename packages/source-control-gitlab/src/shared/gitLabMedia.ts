import type { SourceControlMediaUrl } from "@t3tools/source-control-core/shared/definition";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";

/**
 * A GitLab upload, at `/uploads/<secret>/<file>` on the instance or with the project path in
 * front of it (`/group/project/uploads/<secret>/<file>`). The secret is 32 hex characters and
 * names the upload, so the bytes behind it never change.
 */
export interface GitLabUpload {
  /** The instance's origin, `https://coding.example.com:8443`. */
  readonly origin: string;
  /** The origin's host and port, which is how `glab` names the instance. */
  readonly host: string;
  /** The project path the URL itself names, or null for the instance-root spelling. */
  readonly project: string | null;
  readonly secret: string;
  /** The path segment as the URL spells it, still percent-encoded. */
  readonly rawFileName: string;
  readonly fileName: string;
}

const UPLOAD_SECRET = /^[0-9a-f]{32}$/u;
/** A GitLab project path: any depth of namespaces, ending in the project. */
export const GITLAB_PROJECT_PATH = /^[\w.-]+(?:\/[\w.-]+)*$/u;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** A name safe to put in a path or a download; control characters and separators drop out. */
function safeFileName(value: string, fallback: string): string {
  const name = value.replace(/[\p{Cc}\\/]/gu, "");
  return name.length > 0 ? name : fallback;
}

export function parseGitLabUpload(url: URL): GitLabUpload | null {
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "") {
    return null;
  }
  if (url.password !== "") return null;
  const segments = url.pathname.split("/");
  const at = segments.lastIndexOf("uploads");
  // `/uploads/<secret>/<file>` has two segments after `uploads` and nothing before it but the
  // leading empty one; `/-/system/user/avatar/...` fails the secret test instead.
  if (at < 1 || segments.length - at !== 3) return null;
  const secret = segments[at + 1] ?? "";
  const rawFileName = segments[at + 2] ?? "";
  if (!UPLOAD_SECRET.test(secret) || rawFileName.length === 0) return null;
  // GitLab decodes the segment, so an encoded separator would name a different path.
  const decodedFileName = decodeSegment(rawFileName);
  if (decodedFileName.includes("/") || decodedFileName.includes("\\")) return null;
  if (decodedFileName === "." || decodedFileName === "..") return null;
  const projectSegments = segments
    .slice(1, at)
    .map(decodeSegment)
    .filter((segment) => segment.length > 0);
  const project = projectSegments.length > 0 ? projectSegments.join("/") : null;
  return {
    origin: url.origin,
    host: url.host,
    project,
    secret,
    rawFileName,
    fileName: safeFileName(decodedFileName, "gitlab-upload"),
  };
}

/** Where GitLab serves an upload's bytes to a token: the project-scoped API, not the web route. */
export function gitLabUploadApiUrl(upload: GitLabUpload, project: string): string {
  return `${upload.origin}/api/v4/projects/${encodeURIComponent(project)}/uploads/${upload.secret}/${upload.rawFileName}`;
}

export function gitLabMediaUrl(url: URL): SourceControlMediaUrl | null {
  const upload = parseGitLabUpload(url);
  if (upload === null) return null;
  const kind = mediaKindFromPath(upload.fileName);
  return {
    // The session-cookie route a browser loads, which the server asks for with a token instead.
    fetchUrl: url.href,
    fileName: upload.fileName,
    kind: kind === "image" || kind === "video" ? kind : "unknown",
    immutable: true,
  };
}
