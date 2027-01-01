const APP_ORIGIN = 'https://docsflow.app';

/** True for an https address on docsflow.app or one of its workspaces. */
export function isSafeRedirect(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    (url.hostname === 'docsflow.app' || url.hostname.endsWith('.docsflow.app'))
  );
}

/**
 * Where to send someone after sign-in. `next` comes from the link they
 * clicked, so anything that leaves docsflow.app falls back to the dashboard.
 * It is resolved first and checked after, because `//evil.com` and
 * `/\evil.com` look like paths and are not.
 */
export function resolveRedirect(next: string | null): URL {
  const fallback = new URL('/dashboard', APP_ORIGIN);
  if (!next) return fallback;
  try {
    const url = new URL(next, APP_ORIGIN);
    return isSafeRedirect(url) ? url : fallback;
  } catch {
    return fallback;
  }
}
