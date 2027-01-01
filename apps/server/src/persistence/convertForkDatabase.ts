import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerOwnership from "../serverOwnership.ts";
import { acquireExclusiveLock, sameDatabase } from "./DatabaseMaintenance.ts";
import { classifyMigrations, migrateLegacyFork, readMigrationSnapshot } from "./Migrations.ts";

class ConversionError extends Schema.TaggedError<ConversionError>()("ConversionError", {
  stage: Schema.Literals([
    "confirmation",
    "target",
    "history",
    "lock",
    "backup",
    "backupChanged",
    "migration",
    "verification",
    "commit",
  ]),
  backup: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    switch (this.stage) {
      case "confirmation":
        return "Stop T3 Code and pass --database with an absolute path and --confirm. Conversion requires a backup to return to an older fork build.";
      case "target":
        return "Expected an existing database file without links. Check that the path has not changed.";
      case "history":
        return "Cannot identify this database's migration history. Preserve the database and any adjacent -journal, -wal and -shm files.";
      case "lock":
        return "Could not lock the database. Stop T3 Code and close other database connections before retrying.";
      case "backup":
        return "Could not create and verify a private backup. Check disk space and permissions before retrying. Conversion did not start.";
      case "backupChanged":
        return "The backup changed during conversion. Do not restore it. Preserve the database and any adjacent -journal, -wal and -shm files before retrying.";
      default:
        return `Fork database ${this.stage} failed. The commit status may be uncertain. Keep the verified backup at ${this.backup} and retry the command to check the database before restoring anything.`;
    }
  }
  override get [CliError.userMessage]() {
    return this.message;
  }
}

const isConversionError = Schema.is(ConversionError);

const identifier = (name: string) => '"' + name.replaceAll('"', '""') + '"';

function compareRows(
  copy: NodeSqlite.DatabaseSync,
  source: NodeSqlite.DatabaseSync,
  original: string,
  current = original,
) {
  const rows = (db: NodeSqlite.DatabaseSync, query: string) => {
    const statement = db.prepare(query);
    statement.setReadBigInts(true);
    statement.setReturnArrays(true);
    return statement.iterate();
  };
  const actual = rows(source, current);
  try {
    for (const row of rows(copy, original)) {
      if (!NodeUtil.isDeepStrictEqual(row, actual.next().value))
        throw new Error("Saved rows differ");
    }
    if (!actual.next().done) throw new Error("Saved row count differs");
  } finally {
    actual.return?.();
  }
}

function verify(
  source: NodeSqlite.DatabaseSync,
  copy: NodeSqlite.DatabaseSync,
  selection: "backup" | "converted",
) {
  const checked = selection === "backup" ? copy : source;
  const integrity = checked.prepare("PRAGMA integrity_check").all();
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok")
    throw new Error("Database integrity check failed");
  if (selection === "backup") {
    compareRows(copy, source, "PRAGMA page_count");
    compareRows(copy, source, "SELECT rowid,* FROM sqlite_schema ORDER BY rowid");
  } else {
    const head = copy
      .prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations")
      .get()?.id;
    if (typeof head !== "number") throw new Error("Missing legacy migration history");
    compareRows(
      copy,
      source,
      "SELECT migration_id,created_at,name FROM effect_sql_migrations ORDER BY migration_id",
      `SELECT migration_id,created_at,name FROM effect_sql_migrations WHERE migration_id<=182
       UNION ALL SELECT migration_id,created_at,name FROM fork_sql_migrations WHERE migration_id<=${head}
       ORDER BY migration_id`,
    );
  }

  // Virtual tables expose computed rows. Their shadow tables contain the persisted data.
  const tables = copy
    .prepare(`
    SELECT name,wr FROM pragma_table_list
    WHERE schema='main' AND type IN ('table','shadow') AND name<>'sqlite_schema'
  `)
    .all();
  for (const { name, wr } of tables) {
    if (typeof name !== "string") throw new Error("Missing table name");
    if (selection === "converted" && !name.startsWith("initiative")) continue;
    // Project the original columns after additive fork migrations. Upstream backfills
    // legitimately change other tables, so compare those only before migration.
    const table = identifier(name);
    const columns = copy
      .prepare(`SELECT * FROM ${table}`)
      .columns()
      .map((c) => c.name);
    const values = columns.map(identifier).join(",");
    if (wr) {
      const keys = copy
        .prepare("SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk")
        .all(name);
      const order = keys.map((key) => identifier(String(key.name))).join(",");
      compareRows(copy, source, `SELECT ${values} FROM ${table} ORDER BY ${order}`);
    } else {
      const rowid = ["rowid", "_rowid_", "oid"].find(
        (alias) => !columns.some((c) => c.toLowerCase() === alias),
      );
      if (!rowid) throw new Error("Cannot verify hidden row identity");
      compareRows(copy, source, `SELECT ${rowid},${values} FROM ${table} ORDER BY ${rowid}`);
    }
  }
}

// SQLITE_READONLY_ROLLBACK is the only read failure that permits opening for recovery.
// SQLite rolls back the interrupted transaction while acquiring the exclusive lock.
const SQLITE_READONLY_ROLLBACK = 776;

export const convertForkDatabase = Effect.fn("convertForkDatabase")(function* (
  filename: string,
  confirmed: boolean,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  if (!confirmed || !path.isAbsolute(filename))
    return yield* new ConversionError({ stage: "confirmation" });
  let stage: ConversionError["stage"] = "target";
  let backup: string | undefined;
  const failure = (cause?: unknown) =>
    new ConversionError({ stage, ...(backup ? { backup } : {}), cause });
  return yield* Effect.gen(function* () {
    const file = yield* fs.lstat(filename);
    const resolved = yield* fs.realPath(filename);
    const directory = path.dirname(resolved);
    const checkTarget = Effect.gen(function* () {
      const current = yield* fs.lstat(filename);
      if (
        !sameDatabase(file, current) ||
        Option.getOrNull(current.nlink) !== 1n ||
        (yield* fs.realPath(filename)) !== resolved
      ) {
        return yield* new ConversionError({ stage: "target" });
      }
    });
    yield* checkTarget;
    stage = "history";
    const before = yield* readMigrationSnapshot().pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: resolved, readonly: true })),
      Effect.catchIf(
        ({ reason }) =>
          Predicate.hasProperty(reason.cause, "errcode") &&
          reason.cause.errcode === SQLITE_READONLY_ROLLBACK,
        () => Effect.undefined,
      ),
    );
    if (before) {
      const state = classifyMigrations(before);
      if (state.reason !== undefined || !before.schema.has("orchestration_events"))
        return yield* failure();
      if (!state.legacy) return undefined;
    }

    stage = "lock";
    const { stillOwned } = yield* ServerOwnership.holdServerOwnershipLock(
      path.join(directory, "server-runtime.json"),
    );
    const checkOwnership = Effect.gen(function* () {
      if (!(yield* stillOwned)) return yield* new ConversionError({ stage: "lock" });
      yield* checkTarget;
    });
    yield* checkOwnership;
    let handle: NodeSqlite.DatabaseSync | undefined;
    const client = NodeSqliteClient.layer(
      { filename: `${NodeURL.pathToFileURL(resolved).href}?mode=rw` },
      (db) => {
        handle = db;
      },
    );
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const db = handle;
      if (!db) return yield* failure();
      yield* acquireExclusiveLock(resolved);
      yield* checkOwnership;
      stage = "history";
      const locked = yield* readMigrationSnapshot();
      if (before && !NodeUtil.isDeepStrictEqual(before, locked)) return yield* failure();
      const state = classifyMigrations(locked);
      if (state.reason !== undefined || !locked.schema.has("orchestration_events"))
        return yield* failure();
      if (!state.legacy) return undefined;

      stage = "backup";
      const folder = yield* fs.makeTempDirectory({ directory, prefix: "fork-backup-" });
      const target = path.join(folder, "backup.sqlite");
      yield* checkOwnership;
      yield* fs.writeFile(target, new Uint8Array(), { flag: "wx", mode: 0o600 });
      const targetFile = yield* fs.lstat(target);
      // The native backup must finish before cancellation can release the source connection.
      yield* Effect.tryPromise({
        try: () => NodeSqlite.backup(db, target, { rate: 1024 }),
        catch: failure,
      }).pipe(Effect.uninterruptible);
      const saved = yield* fs.lstat(target);
      if (!sameDatabase(targetFile, saved) || Option.getOrNull(saved.nlink) !== 1n)
        return yield* failure();
      const copy = yield* Effect.acquireRelease(
        Effect.try({
          try: () => new NodeSqlite.DatabaseSync(target, { readOnly: true }),
          catch: failure,
        }),
        (db) => Effect.sync(() => db.close()),
      );
      // data_version only compares observations on the same handle. Keep it open through
      // commit so a write in the backup's WAL cannot evade a main-file identity check.
      const version = Effect.try({
        try: () => copy.prepare("PRAGMA data_version").get()?.data_version,
        catch: failure,
      });
      const baseline = yield* version;
      if (typeof baseline !== "number") return yield* failure();
      const checkBackup = Effect.gen(function* () {
        const current = yield* fs.lstat(target);
        if (
          !sameDatabase(saved, current) ||
          Option.getOrNull(current.nlink) !== 1n ||
          saved.size !== current.size ||
          Option.getOrNull(saved.mtime)?.getTime() !== Option.getOrNull(current.mtime)?.getTime() ||
          (yield* version) !== baseline
        ) {
          return yield* new ConversionError({ stage: "backupChanged" });
        }
      }).pipe(Effect.mapError((cause) => new ConversionError({ stage: "backupChanged", cause })));
      yield* Effect.try({ try: () => verify(db, copy, "backup"), catch: failure });
      yield* checkBackup;
      backup = target;
      yield* checkOwnership;
      stage = "migration";
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* migrateLegacyFork();
            stage = "verification";
            yield* Effect.try({ try: () => verify(db, copy, "converted"), catch: failure });
            yield* checkOwnership;
            yield* checkBackup;
            stage = "commit";
          }),
        )
        .pipe(Effect.tapError(() => checkBackup));
      yield* checkBackup;
      return target;
    }).pipe(Effect.scoped, Effect.provide(client));
  }).pipe(Effect.mapError((cause) => (isConversionError(cause) ? cause : failure(cause))));
}, Effect.scoped);
