import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { convertForkDatabase } from "../persistence/convertForkDatabase.ts";

export const convertForkDbCommand = Command.make("convert-fork-db", {
  database: Flag.String("database").pipe(
    Flag.withDescription("Absolute path to the offline fork database."),
  ),
  confirm: Flag.Boolean("confirm").pipe(
    Flag.withDescription("Create a backup and convert. Restoring the backup discards later work."),
  ),
}).pipe(
  Command.withDescription("Back up and convert an older fork database while T3 Code is stopped."),
  Command.withHandler(({ database, confirm }) =>
    Effect.gen(function* () {
      const backup = yield* convertForkDatabase(database, confirm);
      yield* Console.log(
        backup
          ? `Converted the fork database. Verified backup at ${backup}. Restoring it discards changes made after conversion.`
          : "No legacy fork migrations found. The database was not changed.",
      );
    }),
  ),
);
