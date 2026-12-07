import { isLocalLoopbackHost, isPrivateNetworkHost, isTailnetHost } from "./hostClassification.ts";
import { isLoopbackHost } from "./preview.ts";

export interface ProviderAuthReturnUrlOptions {
  readonly trustedOrigins?: Iterable<string> | undefined;
}

function isTrustedHttpsOrigin(url: URL, trustedOrigins: Iterable<string> | undefined): boolean {
  if (url.protocol !== "https:" || !trustedOrigins) return false;
  for (const candidate of trustedOrigins) {
    try {
      if (new URL(candidate).origin === url.origin) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function providerAuthReturnUrl(
  value: string | undefined,
  options?: ProviderAuthReturnUrlOptions,
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const desktop = ["t3code:", "t3code-dev:"].includes(url.protocol) && url.host === "app";
    const trustedNetworkHost =
      isLoopbackHost(url.hostname) ||
      isLocalLoopbackHost(url.hostname) ||
      isTailnetHost(url.hostname) ||
      isPrivateNetworkHost(url.hostname);
    const web =
      ["http:", "https:"].includes(url.protocol) &&
      (trustedNetworkHost ||
        url.origin === "https://app.t3.codes" ||
        isTrustedHttpsOrigin(url, options?.trustedOrigins));
    if (
      url.username ||
      url.password ||
      (!desktop && !web) ||
      (url.pathname !== "/welcome" &&
        url.pathname !== "/settings" &&
        !url.pathname.startsWith("/settings/"))
    )
      return undefined;
    for (const key of Array.from(url.searchParams.keys())) {
      if (
        url.pathname === "/welcome" ||
        !["machine", "project", "checkout", "environmentId", "instanceId"].includes(key)
      ) {
        url.searchParams.delete(key);
      }
    }
    if (url.pathname !== "/welcome" || !/^#agents:[\w-]+$/u.test(url.hash)) url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}
