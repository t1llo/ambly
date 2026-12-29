import { createBrowserExtensionEnvironmentAtoms } from "@t3tools/client-runtime/state/browserExtension";

import { connectionAtomRuntime } from "../connection/runtime";

export const browserExtensionEnvironment =
  createBrowserExtensionEnvironmentAtoms(connectionAtomRuntime);
