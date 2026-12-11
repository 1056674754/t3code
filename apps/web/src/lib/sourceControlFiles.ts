import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";

/**
 * The file name when `url` is a PDF the server can fetch for this client with a host credential.
 * Only PDFs get the in-app viewer; other host documents still open wherever the host serves them.
 */
export function sourceControlPdfFileName(url: string): string | null {
  const media = sourceControlClients.mediaUrl(url);
  return media !== null && /\.pdf$/iu.test(media.fileName) ? media.fileName : null;
}
