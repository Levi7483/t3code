import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { hasPassingMajority } from "./samples.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeBaseline = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ id: Schema.String, model: Schema.String, passed: Schema.Boolean }),
    ),
  ),
);

export const judgmentCommand = <T extends { id: string }>(
  name: string,
  cases: readonly T[],
  evaluate: (
    test: T,
    generation: ProviderTextGeneration,
    cwd: string,
    modelSelection: ModelSelection,
  ) => Effect.Effect<{ passed: boolean }>,
) =>
  Command.make(
    name,
    {
      model: Flag.String("model"),
      driver: Flag.Literals("driver", ["codex", "claude"]).pipe(Flag.withDefault("codex")),
      out: Flag.String("out"),
      baseline: Flag.String("baseline").pipe(Flag.withDefault("")),
      fixture: Flag.Literals("case", [...cases.map(({ id }) => id), "all"]).pipe(
        Flag.withDefault("all"),
      ),
      "dry-run": Flag.Boolean("dry-run").pipe(Flag.withDefault(false)),
      samples: Flag.Int("samples").pipe(Flag.withDefault(3)),
    },
    Effect.fn("judgment.run")(function* ({
      model,
      driver,
      out,
      baseline,
      fixture,
      samples,
      "dry-run": dry,
    }) {
      if (dry)
        return yield* Effect.log(
          cases.filter((c) => fixture === "all" || fixture === c.id).map((c) => c.id),
        );
      if (samples < 1) throw new Error("Use at least one sample.");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const previous = baseline
        ? yield* fs.readFileString(baseline).pipe(Effect.flatMap(decodeBaseline))
        : [];
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-" + name + "-eval-" });
      const generation =
        driver === "codex"
          ? yield* makeCodexTextGeneration(yield* decodeCodexSettings({}))
          : yield* makeClaudeTextGeneration(yield* decodeClaudeSettings({}));
      const results = [];
      const summary = [];
      for (const test of cases) {
        if (fixture !== "all" && fixture !== test.id) continue;
        const prior = previous.filter((row) => row.id === test.id && row.model === model);
        if (baseline && !prior.length)
          throw new Error(`Missing baseline for ${test.id} on ${model}.`);
        let passed = 0;
        for (let sample = 1; sample <= samples; sample++) {
          const [elapsed, result] = yield* evaluate(test, generation, cwd, {
            instanceId: ProviderInstanceId.make(driver),
            model,
          }).pipe(Effect.timed);
          if (result.passed) passed++;
          results.push({
            id: test.id,
            model,
            sample,
            latencyMs: Duration.toMillis(elapsed),
            ...result,
          });
        }
        summary.push({
          id: test.id,
          model,
          passed,
          samples,
          baselinePassed: prior.filter((row) => row.passed).length,
          baselineSamples: prior.length,
        });
        yield* Effect.log(`${test.id} passed ${passed}/${samples}`);
      }
      yield* fs.makeDirectory(out, { recursive: true });
      yield* fs.writeFileString(path.join(out, "results.json"), yield* encode(results));
      yield* fs.writeFileString(path.join(out, "summary.json"), yield* encode(summary));
      if (!summary.every(hasPassingMajority)) throw new Error(name + " eval failed.");
    }, Effect.scoped),
  );
