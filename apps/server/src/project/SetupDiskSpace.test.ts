import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { HostSystemProbes } from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SetupDiskSpace from "./SetupDiskSpace.ts";

const GiB = 1024 ** 3;

it.effect("measures the drive of the chosen worktree location, also before the folder exists", () =>
  Effect.gen(function* () {
    const probes = yield* HostSystemProbes;
    const statfs = (directory: string) => {
      if (directory === "/drive/new/worktrees" || directory === "/drive/new") {
        return Promise.reject(Object.assign(new Error("no such folder"), { code: "ENOENT" }));
      }
      const freeGiB = directory === "/drive" ? 13 : 900;
      return Promise.resolve({ blocks: 1_000, bsize: GiB, bavail: freeGiB });
    };
    const space = yield* Effect.flatMap(SetupDiskSpace.SetupDiskSpace, ({ read }) => read).pipe(
      Effect.provide(
        SetupDiskSpace.layer.pipe(
          Layer.provide(Layer.succeed(HostSystemProbes, { ...probes, statfs })),
        ),
      ),
    );
    expect(space.setups).toBe(2);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ worktreesDirectory: "/drive/new/worktrees" }),
        ServerConfig.layerTest(process.cwd(), { prefix: "setup-disk-space-" }),
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect("workers whose space was used by something else give way to each other", () =>
  Effect.gen(function* () {
    const [first, second] = [ThreadId.make("first"), ThreadId.make("second")];
    let freeGiB = 13;
    const space = yield* SetupDiskSpace.make(
      Effect.sync(() => ({ free: freeGiB * GiB, total: 1_000 * GiB })),
    );
    yield* space.reserveFor(
      () => Effect.void,
      () => [first, second],
    );
    freeGiB = 9;
    const waits = yield* Deferred.make<string>();
    const waiting = yield* space
      .acquire(first, "checkout", (message) => Deferred.succeed(waits, message))
      .pipe(Effect.forkChild);
    expect(yield* Deferred.await(waits)).toContain("9 GiB free, 13 GiB needed, counting 1 other");
    // Only one fits, and the other one's wait doesn't hold it up.
    yield* space.acquire(second, "checkout", () => Effect.die("The second one waited."));
    yield* space.release(second);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(waiting);
  }),
);
