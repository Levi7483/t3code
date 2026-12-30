import { createComposerDismissals } from "@t3tools/client-runtime/composer-dismissals";
import { File, Paths } from "expo-file-system";

const file = () => new File(Paths.document, "composer-dismissals.json");
export const composerDismissals = createComposerDismissals(
  () => file().textSync(),
  (value) => file().writeSync(value),
);
