import { afterEach, expect, it, vi } from "@effect/vitest";

import { setClientTelemetryTier } from "~/cloud/publicConfig";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  describeClientError,
  reportClientError,
  startClientErrorReporting,
} from "./clientErrorReporting";

afterEach(() => {
  setClientTelemetryTier(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("describes a real error by its class and app frames, and a missing one not at all", () => {
  expect(describeClientError(null)).toBeUndefined();
  expect(describeClientError(undefined)).toBeUndefined();

  const error = new TypeError("private message");
  error.stack =
    "TypeError: private message\n    at open (https://app.t3.codes/assets/index-abc.js:12:3)";
  expect(describeClientError(error)).toEqual({
    errorTag: "TypeError",
    appFrames: ["assets/index-abc.js:12"],
  });
});

it("does not attach global listeners or report errors in the local fork", () => {
  const addEventListener = vi.fn();
  vi.stubGlobal("window", { addEventListener });
  const registryGet = vi.spyOn(appAtomRegistry, "get");
  setClientTelemetryTier("full");

  startClientErrorReporting();
  reportClientError("window.error", new Error("boom"));

  expect(addEventListener).not.toHaveBeenCalled();
  expect(registryGet).not.toHaveBeenCalled();
});
