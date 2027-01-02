import { vi } from "vite-plus/test";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Net from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Migrator from "effect/sql/Migrator";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { initializeV2Database } from "../persistence/initializeV2Database.ts";
import {
  forkMigrationManifest,
  migrationManifest,
  runMigrations,
} from "../persistence/Migrations.ts";
import { migrationSchemaQuery } from "../persistence/migrationSchema.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerOwnership from "../serverOwnership.ts";

const services = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Net.layer,
  FetchHttpClient.layer,
  TestConsole.layer,
);
const convert = (filename: string, confirm = true) =>
  runCliWith(["convert-fork-db", "--database", filename, ...(confirm ? ["--confirm"] : [])]);
const open = (filename: string, readOnly = false) =>
  new NodeSqlite.DatabaseSync(filename, { readOnly });
const preflight = (databasePath: string) =>
  runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });
const create = Effect.fn("create")(function* (filename: string, through?: number) {
  yield* runMigrations({ toMigrationInclusive: through }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename })),
  );
});
const legacy = Effect.fn("legacy")(function* (filename: string, through: number) {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs.readDirectory(import.meta.dirname + "/../persistence/ForkMigrations");
  const loader = Migrator.fromGlob(
    Object.fromEntries(
      names
        .filter((name) => parseInt(name, 10) <= through)
        .map((name) => [
          name,
          () => import(`../persistence/ForkMigrations/${name.slice(0, -3)}.ts`),
        ]),
    ),
  );
  yield* create(filename, 182);
  yield* Migrator.make({})({ loader }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  using db = open(filename);
  db.exec(`
    UPDATE effect_sql_migrations SET created_at = '2026-12-01' WHERE migration_id > 182;
    INSERT INTO initiatives (coordinator_thread_id, goal, created_at, updated_at) VALUES ('thread','keep','a','b');
    INSERT INTO orchestration_v2_projection_threads
      (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES ('child','project','task','replay','default','default','a','b','{"lineage":{"rootThreadId":"thread"}}');
    INSERT INTO orchestration_v2_projection_run_attempts
      (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json)
      VALUES ('attempt','child','run',1,'node','replay','provider','completed','{}');
    INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,payload_json)
      VALUES ('turn','child','provider','node','attempt',1,'completed','{}');
    INSERT INTO orchestration_v2_effect_outbox
      (effect_id,command_id,thread_id,effect_type,payload_json,status,available_at,created_at,updated_at)
      VALUES ('purge','cmd','t','thread-content.purge','{}','pending','a','b','c');
    INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text)
      VALUES ('m','thread','user',0,'a','b','{"text":"Find \`before\\nafter\`."}','stale');
  `);
  if (through >= 193)
    db.exec("INSERT INTO initiative_turn_sources VALUES ('turn','thread','saved',NULL)");
});
const history = (db: NodeSqlite.DatabaseSync) =>
  db.prepare("SELECT * FROM effect_sql_migrations ORDER BY migration_id").all();
const finished = (filename: string) => {
  using db = open(filename, true);
  expect(history(db).map((row) => [row.migration_id, row.name])).toEqual(migrationManifest);
  expect(
    db
      .prepare("SELECT migration_id FROM fork_sql_migrations ORDER BY migration_id")
      .all()
      .map((row) => row.migration_id),
  ).toEqual(forkMigrationManifest.map(([id]) => id));
  expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  expect(db.prepare("SELECT * FROM launch_notices").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM initiative_merge_instructions").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM initiative_queue_actions").all()).toEqual([]);
  expect(db.prepare("SELECT finish_json,supervised FROM initiative_runs").all()).toEqual([]);
};
const backupPaths = Effect.fn("backupPaths")(function* (filename: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readDirectory(path.dirname(filename)))
    .filter((name) => name.startsWith("fork-backup-"))
    .map((name) => path.join(path.dirname(filename), name, "backup.sqlite"));
});
const startup = Effect.void.pipe(Effect.provide(Sqlite.layerConfig));
const cli = Effect.void.pipe(Effect.provide(Sqlite.layerCliConfig));
const home = () =>
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "fork-db-" }), services);
const stops = Array.from({ length: 15 }, (_, i) => 183 + i);

it.effect.each([undefined, 182, ...stops.slice(0, 10)])(
  "upgrades upstream %s and restarts without replay",
  (through) =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* create(dbPath, through);
      expect(preflight(dbPath).status).toBe("ready");
      yield* cli;
      finished(dbPath);
      yield* startup;
      yield* cli;
      finished(dbPath);
      yield* convert(dbPath);
      expect(yield* backupPaths(dbPath)).toEqual([]);
    }).pipe(Effect.provide(home())),
);

it.effect.each(stops)("refuses legacy fork %i on ordinary opens and converts once", (through) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* legacy(dbPath, through);
    const before = yield* fs.readFile(dbPath);
    for (const effect of [cli, startup]) {
      const failure = yield* Effect.flip(effect);
      expect(failure.message).toContain("Stop T3 Code, then run t3 convert-fork-db --database");
      expect(failure.message).toContain(dbPath);
      expect(failure.message).toContain("--confirm");
    }
    expect(preflight(dbPath).status).toBe("blocked");
    yield* Effect.flip(convert(dbPath, false));
    expect(Buffer.from(yield* fs.readFile(dbPath)).equals(before)).toBe(true);
    yield* convert(dbPath);
    finished(dbPath);
    const backups = yield* backupPaths(dbPath);
    expect(backups).toHaveLength(1);
    {
      using old = open(backups[0]!, true);
      using db = open(dbPath, true);
      expect(history(old).at(-1)?.migration_id).toBe(through);
      expect(
        db
          .prepare(
            "SELECT * FROM fork_sql_migrations WHERE migration_id <= ? ORDER BY migration_id",
          )
          .all(through),
      ).toEqual(history(old).slice(182));
      expect(
        db
          .prepare(
            "SELECT provider_turn_id, coordinator_thread_id,run_id FROM initiative_turn_sources",
          )
          .all(),
      ).toEqual([
        {
          provider_turn_id: "turn",
          coordinator_thread_id: "thread",
          run_id: through >= 193 ? "saved" : "run",
        },
      ]);
      expect(db.prepare("SELECT goal FROM initiatives").get()).toEqual({ goal: "keep" });
      expect(
        db.prepare("SELECT deleted_thread_cleanup FROM orchestration_v2_effect_outbox").get(),
      ).toEqual({ deleted_thread_cleanup: 1 });
      expect(
        db.prepare("SELECT search_text FROM orchestration_v2_projection_messages").get(),
      ).toEqual({ search_text: null });
    }
    yield* convert(dbPath);
    expect(yield* backupPaths(dbPath)).toEqual(backups);
    yield* cli;
    yield* startup;
  }).pipe(Effect.provide(home())),
);

it.effect.each([false, true])(
  "requires ownership for fork-only migrations, empty table %s",
  (empty) =>
    Effect.gen(function* () {
      const { dbPath, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
      yield* create(dbPath, 192);
      if (empty) {
        using db = open(dbPath);
        db.exec(
          "CREATE TABLE fork_sql_migrations (migration_id INTEGER PRIMARY KEY, created_at datetime DEFAULT current_timestamp, name TEXT)",
        );
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath);
          expect(yield* Effect.flip(cli)).toBeInstanceOf(Sqlite.ServerOwnsDatabaseError);
        }),
      );
      expect(
        runServicePreflight({
          databasePath: dbPath,
          launcherProtocol: 3,
          trial: { launcherVersion: "0.0.45", updateCommand: "update", cacheBytes: 0 },
        }).status,
      ).toBe("blocked");
      yield* cli;
      finished(dbPath);
    }).pipe(Effect.provide(home())),
);

it.effect.each([
  "DELETE FROM effect_sql_migrations WHERE migration_id=196",
  "DELETE FROM effect_sql_migrations WHERE migration_id=184",
  "UPDATE effect_sql_migrations SET name='DeletedThreadCleanupClaims' WHERE migration_id=183",
  "DELETE FROM effect_sql_migrations WHERE migration_id>182",
  "DROP TABLE effect_sql_migrations",
  "INSERT INTO effect_sql_migrations (migration_id,name) VALUES (198,'Future')",
  "DROP INDEX idx_initiative_work_marks_initiative",
  "CREATE TABLE fork_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
  "CREATE TABLE fork_sql_migrations (wrong INTEGER)",
  "ALTER TABLE orchestration_v2_effect_outbox ADD COLUMN deleted_thread_cleanup INTEGER",
])("refuses inconsistent legacy state after %s", (damage) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* legacy(dbPath, 196);
    {
      using db = open(dbPath);
      db.exec(damage);
    }
    const before = yield* fs.readFile(dbPath);
    expect(preflight(dbPath).status).toBe("blocked");
    yield* Effect.flip(cli);
    yield* Effect.flip(convert(dbPath));
    expect(Buffer.from(yield* fs.readFile(dbPath)).equals(before)).toBe(true);
    expect(yield* backupPaths(dbPath)).toEqual([]);
  }).pipe(Effect.provide(home())),
);

it.effect.each([
  "DELETE FROM fork_sql_migrations",
  "DELETE FROM fork_sql_migrations WHERE migration_id=191",
  // A build that had 199 before 198: 198 would never run there.
  "DELETE FROM fork_sql_migrations WHERE migration_id=198",
  "UPDATE fork_sql_migrations SET name='Unknown' WHERE migration_id=197",
  "INSERT INTO fork_sql_migrations (migration_id,name) SELECT MAX(migration_id)+1,'Future' FROM fork_sql_migrations",
  "DROP TABLE fork_sql_migrations",
  "ALTER TABLE fork_sql_migrations DROP COLUMN created_at",
  "ALTER TABLE fork_sql_migrations RENAME TO previous; CREATE TABLE fork_sql_migrations AS SELECT * FROM previous UNION ALL SELECT * FROM previous WHERE migration_id=195",
  "DELETE FROM effect_sql_migrations WHERE migration_id=192",
])("refuses inconsistent split history after %s", (damage) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* create(dbPath);
    {
      using db = open(dbPath);
      db.exec(damage);
    }
    expect(preflight(dbPath).status).toBe("blocked");
    yield* Effect.flip(cli);
    yield* Effect.flip(convert(dbPath));
  }).pipe(Effect.provide(home())),
);

it.effect("reports the source of a refused legacy import without publishing a copy", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const source = dbPath.replace("statev2.sqlite", "state.sqlite");
    yield* legacy(source, 193);
    const before = yield* fs.readFile(source);
    expect((yield* Effect.flip(initializeV2Database(dbPath))).message).toContain(source);
    expect(preflight(dbPath)).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining(source),
    });
    expect(yield* fs.exists(dbPath)).toBe(false);
    expect(yield* fs.readFile(source)).toEqual(before);
  }).pipe(Effect.provide(home())),
);

it.effect("backs up committed WAL content after ownership and reader contention clear", () =>
  Effect.gen(function* () {
    const { dbPath, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* legacy(dbPath, 193);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath);
        yield* Effect.flip(convert(dbPath));
      }),
    );
    let main, wal;
    {
      using db = open(dbPath);
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE initiatives SET goal='WAL';",
      );
      using reader = open(dbPath, true);
      reader.exec("BEGIN; SELECT * FROM initiatives");
      yield* Effect.flip(convert(dbPath));
      expect(yield* backupPaths(dbPath)).toEqual([]);
      main = yield* fs.readFile(dbPath);
      wal = yield* fs.readFile(dbPath + "-wal");
    }
    yield* fs.writeFile(dbPath, main);
    yield* fs.writeFile(dbPath + "-wal", wal);
    yield* convert(dbPath);
    using backup = open((yield* backupPaths(dbPath))[0]!, true);
    expect(backup.prepare("SELECT goal FROM initiatives").get()).toEqual({ goal: "WAL" });
    finished(dbPath);
  }).pipe(Effect.provide(home())),
);

it.effect.each([184, 196])("rolls back a failure at %i and requires an explicit retry", (id) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* legacy(dbPath, 193);
    {
      const original = NodeSqlite.DatabaseSync.prototype.prepare;
      const statement =
        id === 184
          ? "orchestration_v2_projection_messages_latest_authored_idx"
          : "ALTER TABLE initiative_runs ADD COLUMN finish_json";
      let failed = false;
      using _fault = vi
        .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
        .mockImplementation(function (this: NodeSqlite.DatabaseSync, query: string) {
          if (query.includes(statement) && !query.includes("sqlite_schema")) {
            failed = true;
            return original.call(this, "SELECT * FROM interrupted_migration");
          }
          return original.call(this, query);
        });
      yield* Effect.flip(convert(dbPath));
      expect(failed).toBe(true);
    }
    expect(yield* backupPaths(dbPath)).toHaveLength(1);
    expect((yield* Effect.flip(startup)).message).toContain("convert-fork-db");
    {
      using db = open(dbPath);
      expect(history(db).at(-1)?.migration_id).toBe(193);
      expect(
        db
          .prepare(
            "SELECT name FROM pragma_table_info('orchestration_v2_effect_outbox') WHERE name='deleted_thread_cleanup'",
          )
          .get(),
      ).toBeUndefined();
      expect(
        db
          .prepare("SELECT name FROM pragma_table_info('initiative_runs') WHERE name='supervised'")
          .get(),
      ).toBeUndefined();
    }
    yield* convert(dbPath);
    finished(dbPath);
  }).pipe(Effect.provide(home())),
);

it.effect("refuses missing confirmation, aliases, an unavailable backup and a changed target", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* legacy(dbPath, 192);
    const before = yield* fs.readFile(dbPath);
    yield* Effect.flip(convert(dbPath, false));
    yield* Effect.flip(convert("relative.sqlite"));
    yield* Effect.flip(convert(dbPath + ".missing"));
    expect(yield* fs.exists(dbPath + ".missing")).toBe(false);
    yield* fs.symlink(dbPath, dbPath + ".link");
    yield* Effect.flip(convert(dbPath + ".link"));
    yield* fs.link(dbPath, dbPath + ".alias");
    yield* Effect.flip(convert(dbPath));
    yield* fs.remove(dbPath + ".alias");
    expect(yield* backupPaths(dbPath)).toEqual([]);
    yield* Effect.flip(
      convert(dbPath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          makeTempDirectory: () => fs.makeTempDirectory({ directory: dbPath }),
        }),
      ),
    );
    expect(Buffer.from(yield* fs.readFile(dbPath)).equals(before)).toBe(true);
    yield* Effect.flip(
      convert(dbPath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          makeTempDirectory: (options) =>
            Effect.gen(function* () {
              yield* fs.rename(dbPath, dbPath + ".old");
              yield* fs.writeFile(dbPath, before);
              return yield* fs.makeTempDirectory(options);
            }),
        }),
      ),
    );
    expect(Buffer.from(yield* fs.readFile(dbPath)).equals(before)).toBe(true);
    expect(Buffer.from(yield* fs.readFile(dbPath + ".old")).equals(before)).toBe(true);
    yield* convert(dbPath);
    finished(dbPath);
  }).pipe(Effect.provide(home())),
);

it.effect.each(["backup collision", "ownership changed", "verification failed"])(
  "refuses conversion when %s",
  (failure) =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* legacy(dbPath, 193);
      const before = yield* fs.readFile(dbPath);
      let reached = false;
      {
        const original = NodeSqlite.DatabaseSync.prototype.prepare;
        using _fault = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, query: string) {
            if (
              failure === "verification failed" &&
              query === "PRAGMA integrity_check" &&
              this.location()?.endsWith("backup.sqlite")
            ) {
              reached = true;
              return original.call(this, "SELECT 'corrupt' AS integrity_check");
            }
            return original.call(this, query);
          });
        const refused = yield* Effect.flip(
          convert(dbPath).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              makeTempDirectory: (options) =>
                Effect.gen(function* () {
                  const folder = yield* fs.makeTempDirectory(options);
                  if (failure === "backup collision") {
                    reached = true;
                    yield* fs.writeFileString(path.join(folder, "backup.sqlite"), "keep");
                  }
                  if (failure === "ownership changed") {
                    reached = true;
                    const lock = path.join(path.dirname(dbPath), "server-owner.sqlite");
                    yield* fs.rename(lock, lock + ".old");
                    yield* fs.writeFileString(lock, "");
                  }
                  return folder;
                }),
            }),
          ),
        );
        if (failure === "verification failed") expect(refused).toMatchObject({ stage: "backup" });
      }

      expect(reached).toBe(true);
      expect(Buffer.from(yield* fs.readFile(dbPath)).equals(before)).toBe(true);
      if (failure === "backup collision")
        expect(yield* fs.readFileString((yield* backupPaths(dbPath))[0]!)).toBe("keep");
      yield* convert(dbPath);
      finished(dbPath);
    }).pipe(Effect.provide(home())),
);

it.effect("refuses --no-confirm before taking ownership", () =>
  Effect.gen(function* () {
    const { dbPath, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* legacy(dbPath, 193);
    const before = yield* fs.readFile(dbPath);
    const failure = yield* Effect.flip(
      runCliWith(["convert-fork-db", "--database", dbPath, "--no-confirm"]),
    );
    expect(failure).toMatchObject({ stage: "confirmation" });
    expect(
      yield* fs.exists(path.join(path.dirname(serverRuntimeStatePath), "server-owner.sqlite")),
    ).toBe(false);
    expect(Buffer.from(yield* fs.readFile(dbPath)).equals(before)).toBe(true);
  }).pipe(Effect.provide(home())),
);

it.effect("rolls back a changed initiative goal before commit", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* legacy(dbPath, 193);
    {
      using db = open(dbPath);
      db.exec(`CREATE TRIGGER simulate_write AFTER DELETE ON effect_sql_migrations
        WHEN OLD.migration_id=183 BEGIN UPDATE initiatives SET goal='changed'; END`);
    }
    expect(yield* Effect.flip(convert(dbPath))).toMatchObject({ stage: "verification" });
    expect(yield* backupPaths(dbPath)).toHaveLength(1);
    {
      using db = open(dbPath);
      expect(history(db).at(-1)?.migration_id).toBe(193);
      expect(db.prepare("SELECT goal FROM initiatives").get()).toEqual({ goal: "keep" });
      db.exec("DROP TRIGGER simulate_write");
    }
    yield* convert(dbPath);
    finished(dbPath);
  }).pipe(Effect.provide(home())),
);

it.effect("refuses a valid history change before exclusive access", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* legacy(dbPath, 193);
    let applied = false;
    const failure = yield* Effect.flip(
      convert(dbPath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          lstat: (name) =>
            Effect.gen(function* () {
              if (
                !applied &&
                name === dbPath &&
                (yield* fs.exists(path.join(path.dirname(name), "server-owner.sqlite")))
              ) {
                applied = true;
                const loader = Migrator.fromGlob({
                  "194_InitiativeRunBoards.ts": () =>
                    import("../persistence/ForkMigrations/194_InitiativeRunBoards.ts"),
                });
                yield* Migrator.make({})({ loader }).pipe(
                  Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
                  Effect.orDie,
                );
              }
              return yield* fs.lstat(name);
            }),
        }),
      ),
    );
    expect(applied).toBe(true);
    expect(failure).toMatchObject({ stage: "history" });
    expect(yield* backupPaths(dbPath)).toEqual([]);
    {
      using db = open(dbPath, true);
      expect(history(db).at(-1)?.migration_id).toBe(194);
    }
    yield* convert(dbPath);
    finished(dbPath);
  }).pipe(Effect.provide(home())),
);

it.effect.each(["message", "composite key", "after verification"])(
  "rejects changed backup content: %s",
  (when) =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* legacy(dbPath, 193);
      {
        using db = open(dbPath);
        db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE extra(a INTEGER,b TEXT,c BLOB,d TEXT,PRIMARY KEY(a,b)) WITHOUT ROWID;
        INSERT INTO extra VALUES(9223372036854775807,'two',x'00ff',NULL),(1,'one',x'00ff',NULL)`);
        expect(
          db
            .prepare(
              "SELECT count(*) AS n FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'stale'",
            )
            .get(),
        ).toEqual({ n: 1 });
      }
      let changed = false;
      let writes = false;
      {
        const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
        using _watch = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, query: string) {
            if (query.includes("INSERT INTO fork_sql_migrations")) writes = true;
            return prepare.call(this, query);
          });
        const failure = yield* Effect.flip(
          convert(dbPath).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              lstat: (name) =>
                Effect.gen(function* () {
                  const file = yield* fs.lstat(name);
                  if (
                    name.endsWith("backup.sqlite") &&
                    !changed &&
                    Number(file.size) > 0 &&
                    (when !== "after verification" || writes)
                  ) {
                    using copy = open(name);
                    copy.exec(
                      when === "composite key"
                        ? "UPDATE extra SET c=x'0000' WHERE b='two'"
                        : `UPDATE orchestration_v2_projection_messages SET payload_json='{"text":"LOST"}' WHERE message_id='m'`,
                    );
                    expect(copy.prepare("PRAGMA integrity_check").all()).toEqual([
                      { integrity_check: "ok" },
                    ]);
                    changed = true;
                  }
                  return file;
                }),
            }),
          ),
        );
        expect(changed).toBe(true);
        expect(writes).toBe(when === "after verification");
        expect(failure).toMatchObject({
          stage: when === "after verification" ? "backupChanged" : "backup",
        });
        expect(failure.message).not.toContain("verified backup at");
      }
      {
        using db = open(dbPath, true);
        expect(history(db).at(-1)?.migration_id).toBe(193);
      }
      yield* convert(dbPath);
      finished(dbPath);
    }).pipe(Effect.provide(home())),
);

it.effect.each(["legacy", "split"])("refuses missing instructions on %s databases", (mode) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    if (mode === "legacy") yield* legacy(dbPath, 183);
    else yield* create(dbPath);
    {
      using db = open(dbPath);
      db.exec("ALTER TABLE initiatives DROP COLUMN instructions");
    }
    expect(preflight(dbPath)).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("initiatives.instructions"),
    });
    for (const effect of [cli, startup])
      expect((yield* Effect.flip(effect)).message).toContain("initiatives.instructions");
    expect(yield* Effect.flip(convert(dbPath))).toMatchObject({ stage: "history" });
    expect(yield* backupPaths(dbPath)).toEqual([]);
  }).pipe(Effect.provide(home())),
);

const interruptWrite = Effect.fn("interruptWrite")(function* (dbPath: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const status = yield* spawner
    .exitCode(
      ChildProcess.make(process.execPath, [
        "-e",
        `
      const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA cache_size=2; BEGIN EXCLUSIVE");
      db.exec("UPDATE initiatives SET goal=hex(zeroblob(131072)); CREATE TABLE interrupted AS SELECT * FROM initiatives;");
      process.exit(82);
    `,
        dbPath,
      ]),
    )
    .pipe(Effect.timeout("15 seconds"));
  expect(status).toBe(82);
  const needsRollback = () => {
    using db = open(dbPath, true);
    expect(() => db.prepare("SELECT * FROM initiatives").get()).toThrowError(
      expect.objectContaining({ errcode: 776 }),
    );
  };
  needsRollback();
  return needsRollback;
});

it.live("recovers a hot journal only on a confirmed retry with ownership", () =>
  Effect.gen(function* () {
    const { dbPath, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
    yield* legacy(dbPath, 193);
    const needsRollback = yield* interruptWrite(dbPath);
    yield* Effect.flip(startup);
    yield* Effect.flip(convert(dbPath, false));
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath);
        expect(yield* Effect.flip(convert(dbPath))).toMatchObject({ stage: "lock" });
      }),
    );
    needsRollback();
    expect(yield* backupPaths(dbPath)).toEqual([]);
    yield* convert(dbPath);
    finished(dbPath);
    for (const file of [dbPath, ...(yield* backupPaths(dbPath))]) {
      using db = open(file, true);
      expect(db.prepare("SELECT goal FROM initiatives").get()).toEqual({ goal: "keep" });
    }
  }).pipe(Effect.provide(home())),
);

it.effect.each(["split", "upstream"])(
  "blocks missing launch_notices.expires_at on %s before upgrading",
  (mode) =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const split = mode === "split";
      yield* runMigrations(
        split ? { toForkMigrationInclusive: 193 } : { toMigrationInclusive: 190 },
      ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      {
        using db = open(dbPath);
        db.exec("ALTER TABLE launch_notices DROP COLUMN expires_at");
      }
      expect(preflight(dbPath)).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining("launch_notices.expires_at"),
      });
      for (const effect of [startup, cli]) {
        expect((yield* Effect.flip(effect)).message).toContain("launch_notices.expires_at");
      }
      expect(yield* Effect.flip(convert(dbPath))).toMatchObject({ stage: "history" });
      expect(yield* backupPaths(dbPath)).toEqual([]);
      {
        using db = open(dbPath);
        expect(history(db).at(-1)?.migration_id).toBe(split ? 192 : 190);
        if (split)
          expect(
            db.prepare("SELECT MAX(migration_id) AS f FROM fork_sql_migrations").get(),
          ).toEqual({ f: 193 });
        else
          expect(
            db.prepare("SELECT name FROM sqlite_schema WHERE name='fork_sql_migrations'").get(),
          ).toBeUndefined();
        db.exec("ALTER TABLE launch_notices ADD COLUMN expires_at TEXT NOT NULL");
      }
      expect(preflight(dbPath).status).toBe("ready");
      yield* convert(dbPath);
      expect(yield* backupPaths(dbPath)).toEqual([]);
      yield* startup;
      finished(dbPath);
    }).pipe(Effect.provide(home())),
);

it.effect("refuses SQLite code 1 on the initial schema read before ownership", () =>
  Effect.gen(function* () {
    const { dbPath, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* legacy(dbPath, 193);
    let injected = false;
    {
      const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
      using _fault = vi
        .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
        .mockImplementation(function (this: NodeSqlite.DatabaseSync, query: string) {
          if (!injected && query.includes(migrationSchemaQuery.trim())) {
            injected = true;
            return prepare.call(this, "SELECT * FROM missing_fixture_table");
          }
          return prepare.call(this, query);
        });
      const result = yield* Effect.result(convert(dbPath));
      expect(injected).toBe(true);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { stage: "history", cause: { reason: { cause: { errcode: 1 } } } },
      });
    }
    expect(
      yield* fs.exists(path.join(path.dirname(serverRuntimeStatePath), "server-owner.sqlite")),
    ).toBe(false);
    expect(yield* backupPaths(dbPath)).toEqual([]);
    {
      using db = open(dbPath, true);
      expect(history(db).at(-1)?.migration_id).toBe(193);
    }
    yield* convert(dbPath);
    finished(dbPath);
  }).pipe(Effect.provide(home())),
);

it.live("rejects an invalid first snapshot recovered from a hot journal", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* legacy(dbPath, 193);
    {
      using db = open(dbPath);
      db.exec("ALTER TABLE initiatives DROP COLUMN instructions");
    }
    yield* interruptWrite(dbPath);
    expect(yield* Effect.result(convert(dbPath))).toMatchObject({
      _tag: "Failure",
      failure: { stage: "history" },
    });
    expect(yield* backupPaths(dbPath)).toEqual([]);
    using db = open(dbPath, true);
    expect(history(db).at(-1)?.migration_id).toBe(193);
    expect(db.prepare("SELECT goal FROM initiatives").get()).toEqual({ goal: "keep" });
    expect(preflight(dbPath)).toMatchObject({
      status: "blocked",
      reason: expect.stringContaining("initiatives.instructions"),
    });
  }).pipe(Effect.provide(home())),
);
