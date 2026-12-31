import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
