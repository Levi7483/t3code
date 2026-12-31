import { createComposerDismissals } from "@t3tools/client-runtime/composer-dismissals";
import { t3Platform } from "../platform/native.ts";

const file = "composer-dismissals.json";
let writes = Promise.resolve();
export const composerDismissals = createComposerDismissals(
  () => t3Platform().readCacheFileSync(file),
  (value) => {
    writes = writes.then(() => t3Platform().writeCacheFile(file, value)).catch(() => undefined);
  },
);
