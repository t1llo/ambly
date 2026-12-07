// Local fork: icons never come from the network, so rendering a link or tool call tells no
// site or favicon service what an agent touched. Callers fall back to their generic icon.

function inlineImageUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || rawUrl.length > 4096) return null;
  try {
    const url = new URL(rawUrl);
    return url.protocol === "data:" ? url.href : null;
  } catch {
    return null;
  }
}

export function toolActivityFaviconUrl(
  icon: {
    readonly pageUrl: string;
    readonly faviconUrl?: string | undefined;
    readonly faviconUrlDark?: string | undefined;
  },
  appearance: "light" | "dark",
  _size = 32,
): string | null {
  return appearance === "dark"
    ? (inlineImageUrl(icon.faviconUrlDark) ?? inlineImageUrl(icon.faviconUrl))
    : inlineImageUrl(icon.faviconUrl);
}

export function faviconUrlForOrigin(_rawUrl: string | null | undefined, _size = 32): string | null {
  return null;
}
