import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as Config from "../config.ts";
import { HostSystemProbes, severeDiskFreeBytes } from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";

const GiB = 1024 ** 3;
/**
 * For one checkout and dependency install, in full. Where the file system clones packages from a
 * shared store, as on macOS, a setup uses much less.
 */
const SETUP_BYTES = 4 * GiB;
/** What a setup still needs once its checkout is on the disk. */
const INSTALL_BYTES = 3 * GiB;
export type SetupStep = "checkout" | "install";
/** Without a setup script the agent installs the dependencies, which T3 Code can't see. */
const AGENT_INSTALL_MS = 15 * 60_000;
/** Backstop for a worker that was given space but whose setup never began. */
const UNUSED_MS = 15 * 60_000;
const RECHECK_MS = 60_000;

export interface SetupSpace {
  /** How many more setups fit. Infinity when free space can't be read. */
  readonly setups: number;
  /** For a task that has to wait. The message can be shown to the user. */
  readonly wait: { readonly at: string; readonly message: string };
}

/**
 * Shares the free space on the worktrees' volume between setups. A setup counts in full until it
 * ends, even once part of its space is in use, since that part can't be measured.
 */
export class SetupDiskSpace extends Context.Service<
  SetupDiskSpace,
  {
    readonly read: Effect.Effect<SetupSpace>;
    /**
     * Runs `start` with the space there is, and then reserves some for each worker it is about to
     * start. No other setup takes any meanwhile.
     */
    readonly reserveFor: <A, E, R>(
      start: (space: SetupSpace) => Effect.Effect<A, E, R>,
      threadsOf: (result: A) => ReadonlyArray<ThreadId>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Reserves space for the next step of a setup, after waiting its turn for enough of it. Space
     * reserved earlier is checked again, since something else may have used it.
     */
    readonly acquire: (
      threadId: ThreadId,
      step: SetupStep,
      onWait: (message: string) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    /** Counts a setup that nothing may hold back. */
    readonly count: (threadId: ThreadId) => Effect.Effect<void>;
    readonly release: (threadId: ThreadId) => Effect.Effect<void>;
    /** Keeps the space for as long as an agent's own install may take. */
    readonly releaseAfterInstall: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/project/SetupDiskSpace") {}

// Rounded away from each other, so a shortage never reads as enough.
const freeText = (bytes: number) => `${Math.floor((bytes / GiB) * 10) / 10} GiB`;
const neededText = (bytes: number) => `${Math.ceil((bytes / GiB) * 10) / 10} GiB`;

interface Setup {
  /** Its step has begun. Otherwise it waits, or was picked and is about to begin. */
  readonly runs: boolean;
  readonly endsAt: number;
}

interface Volume {
  readonly free: number;
  readonly total: number;
}

const makeReadVolume = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { worktreesDir } = yield* Config.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const probes = yield* HostSystemProbes;
  const home = yield* HostProcess.HomeDirectory;

  // The worktree location is created with its first worktree.
  const statExisting = (directory: string): ReturnType<typeof probes.statfs> =>
    probes.statfs(directory).catch((error: NodeJS.ErrnoException) => {
      const parent = path.dirname(directory);
      if (error.code !== "ENOENT" || parent === directory) throw error;
      return statExisting(parent);
    });

  let probe: Promise<Volume | null> | null = null;
  return Effect.gen(function* () {
    const { worktreesDirectory } = yield* settings.getSettings.pipe(
      Effect.orElseSucceed(() => ({ worktreesDirectory: "" })),
    );
    const directory = resolveWorktreesDirectory(worktreesDirectory, worktreesDir, path, home);
    if (directory === null) return null;
    // One call at a time: a hung network mount would otherwise use up Node's file threads.
    probe ??= statExisting(directory)
      .then(({ blocks, bsize, bavail }) => ({ free: bavail * bsize, total: blocks * bsize }))
      .catch(() => null)
      .finally(() => {
        probe = null;
      });
    const current = probe;
    return yield* Effect.promise(() => current);
  }).pipe(Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(null) }));
});

/** `readVolume` gives null when the free space can't be read. Setups then don't wait for it. */
export const make = Effect.fnUntraced(function* (readVolume: Effect.Effect<Volume | null>) {
  /**
   * In the order they came. A setup goes ahead once it fits beside those that run and all that
   * came before it, so none overtakes another and no two wait for each other.
   */
  const line = new Map<ThreadId, Setup>();
  const turn = yield* Semaphore.make(1);

  /** `threadId` is null for a setup that would come last. */
  const measure = Effect.fnUntraced(function* (threadId: ThreadId | null, step: SetupStep) {
    const volume = yield* readVolume;
    if (volume === null) yield* Effect.logWarning("Could not read the free disk space");
    const nowMs = yield* Clock.currentTimeMillis;
    let others = 0;
    let before = true;
    let first = true;
    for (const [id, setup] of line) {
      if (setup.endsAt <= nowMs) {
        line.delete(id);
      } else if (id === threadId) {
        before = false;
      } else if (before || setup.runs) {
        others++;
        if (!setup.runs) first = false;
      }
    }
    const free = volume?.free ?? Infinity;
    // With a setup waiting before it, it must leave room for that one beside all of its own space.
    const own = step === "install" && first ? INSTALL_BYTES : SETUP_BYTES;
    const floor = volume === null ? 0 : severeDiskFreeBytes(volume.total);
    const needed = floor + others * SETUP_BYTES + own;
    const counted = others === 0 ? "" : `, counting ${others} other${others === 1 ? "" : "s"}`;
    return {
      nowMs,
      setups: Math.max(0, Math.floor((free - needed) / SETUP_BYTES) + 1),
      message: `Not enough disk space to set up this worker: ${freeText(free)} free, ${neededText(needed)} needed${counted}.`,
    };
  });

  const read = measure(null, "checkout").pipe(
    Effect.map(({ nowMs, setups, message }) => ({
      setups,
      wait: { at: DateTime.formatIso(DateTime.makeUnsafe(nowMs + RECHECK_MS)), message },
    })),
  );

  const reserveFor: SetupDiskSpace["Service"]["reserveFor"] = Effect.fn(
    "SetupDiskSpace.reserveFor",
  )(function* (start, threadsOf) {
    const result = yield* start(yield* read);
    const endsAt = (yield* Clock.currentTimeMillis) + UNUSED_MS;
    for (const threadId of threadsOf(result)) {
      line.set(threadId, { runs: false, endsAt });
    }
    return result;
  }, turn.withPermit);

  const count: SetupDiskSpace["Service"]["count"] = (threadId) =>
    Effect.sync(() => {
      line.set(threadId, { runs: true, endsAt: Infinity });
    });

  const release = (threadId: ThreadId) => Effect.sync(() => line.delete(threadId));

  const acquire: SetupDiskSpace["Service"]["acquire"] = Effect.fn("SetupDiskSpace.acquire")(
    function* (threadId, step, onWait) {
      const take = Effect.gen(function* () {
        const { setups, message } = yield* measure(threadId, step);
        line.set(threadId, { runs: setups > 0, endsAt: Infinity });
        return setups > 0 ? null : message;
      }).pipe(turn.withPermit);
      while (true) {
        const message = yield* take;
        if (message === null) return;
        yield* onWait(message);
        yield* Effect.sleep(RECHECK_MS);
      }
    },
    (effect, threadId) => Effect.onError(effect, () => release(threadId)),
  );

  const releaseAfterInstall = Effect.fnUntraced(function* (threadId: ThreadId) {
    const endsAt = (yield* Clock.currentTimeMillis) + AGENT_INSTALL_MS;
    line.set(threadId, { runs: true, endsAt });
  });

  return SetupDiskSpace.of({
    read,
    reserveFor,
    acquire,
    count,
    release,
    releaseAfterInstall,
  });
});

export const layer = Layer.effect(SetupDiskSpace, Effect.flatMap(makeReadVolume, make));
