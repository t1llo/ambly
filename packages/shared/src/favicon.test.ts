import { describe, expect, it } from "@effect/vitest";

import { faviconUrlForOrigin, toolActivityFaviconUrl } from "./favicon.ts";

describe("favicons", () => {
  it("never point at the network, only at inline images", () => {
    expect(faviconUrlForOrigin("https://github.com/pingdotgg/t3code", 64)).toBeNull();
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: "https://example.com/icon.png" },
        "light",
      ),
    ).toBeNull();
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://github.com", faviconUrl: "data:image/png;base64,AA==" },
        "dark",
      ),
    ).toBe("data:image/png;base64,AA==");
  });
});
