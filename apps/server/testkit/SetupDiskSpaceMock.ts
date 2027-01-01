import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SetupDiskSpace from "../src/project/SetupDiskSpace.ts";

const GiB = 1024 ** 3;

/** The real space count over a pretend disk of 1,000 GiB. Null when it can't be read. */
export const layerWithDisk = (freeGiB: () => number | null) =>
  Layer.effect(
    SetupDiskSpace.SetupDiskSpace,
    SetupDiskSpace.make(
      Effect.sync(() => {
        const free = freeGiB();
        return free === null ? null : { free: free * GiB, total: 1_000 * GiB };
      }),
    ),
  );

/** For tests that aren't about disk space, so that a full test machine can't change them. */
export const layerRoomy = layerWithDisk(() => 900);
