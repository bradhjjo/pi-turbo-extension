import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerBatchTools } from "./batch-tools.js";
import { registerCodeExec } from "./code-exec.js";
import { registerHooks } from "./hooks.js";

export default function piTurboExtension(pi: ExtensionAPI): void {
  if (process.env.PI_TURBO_BATCH_TOOLS !== "0") registerBatchTools(pi);
  if (process.env.PI_TURBO_CODE_EXEC !== "0") registerCodeExec(pi);
  registerHooks(pi);
}
