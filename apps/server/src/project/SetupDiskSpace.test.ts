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

it.effect("setups go ahead in order, each only when those before it fit too", () =>
  Effect.gen(function* () {
    const [first, second] = [ThreadId.make("first"), ThreadId.make("second")];
    let freeGiB = 13;
    const space = yield* SetupDiskSpace.make(
      Effect.sync(() => ({ free: freeGiB * GiB, total: 1_000 * GiB })),
    );
    const waits = Effect.fnUntraced(function* (threadId: ThreadId, step: SetupDiskSpace.SetupStep) {
      const message = yield* Deferred.make<string>();
      const fiber = yield* space
        .acquire(threadId, step, (text) => Deferred.succeed(message, text))
        .pipe(Effect.forkChild);
      return { message: yield* Deferred.await(message), fiber };
    });
    const goesAhead = (threadId: ThreadId, step: SetupDiskSpace.SetupStep) =>
      space.acquire(threadId, step, (text) => Effect.die(text));

    // Something else used the space for one of the two. The second one gives way.
    yield* space.reserveFor(
      () => Effect.void,
      () => [first, second],
    );
    freeGiB = 9;
    yield* goesAhead(first, "checkout");
    const checkout = yield* waits(second, "checkout");
    expect(checkout.message).toContain("9 GiB free, 13 GiB needed, counting 1 other");
    freeGiB = 13;
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(checkout.fiber);

    // Both wait again before their install, and the first one still goes first.
    freeGiB = 7;
    const firstInstall = yield* waits(first, "install");
    const secondInstall = yield* waits(second, "install");
    expect(secondInstall.message).toContain("7 GiB free, 13 GiB needed, counting 1 other");
    freeGiB = 8;
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(firstInstall.fiber);
    expect(secondInstall.fiber.pollUnsafe()).toBeUndefined();
    yield* space.release(first);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(secondInstall.fiber);
  }),
);
