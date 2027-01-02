#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { hasPassingMajority } from "../shared/samples.ts";
import { cases, type WaitingQuestionCase } from "./cases.ts";
import { problemsWith } from "./grade.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const askedOf = (questions: WaitingQuestionCase["openQuestions"] = []) =>
  questions.map((asked) => (typeof asked === "string" ? { question: asked } : asked));
const decodeBaseline = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ id: Schema.String, model: Schema.String, passed: Schema.Boolean }),
    ),
  ),
);

const command = Command.make(
  "waiting-questions",
  {
    model: Flag.String("model"),
    driver: Flag.Literals("driver", ["codex", "claude"]).pipe(Flag.withDefault("codex")),
    out: Flag.String("out"),
    baseline: Flag.String("baseline").pipe(Flag.withDefault("")),
    fixture: Flag.Literals("case", [...cases.map(({ id }) => id), "all"]).pipe(
      Flag.withDefault("all"),
    ),
    samples: Flag.Int("samples").pipe(Flag.withDefault(3)),
  },
  Effect.fn("waitingQuestions.run")(function* ({ model, driver, out, baseline, fixture, samples }) {
    if (samples < 1) throw new Error("Use at least one sample.");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const previous = baseline
      ? yield* fs.readFileString(baseline).pipe(Effect.flatMap(decodeBaseline))
      : [];
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-waiting-questions-eval-" });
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
        const [elapsed, result] = yield* generation
          .findWaitingQuestions({
            cwd,
            finalReply: test.finalReply,
            earlierReplies: test.earlierReplies ?? [],
            openQuestions: askedOf(test.openQuestions),
            shownQuestions: askedOf(test.shownQuestions),
            approvesTasksInApp: test.approvesTasksInApp ?? false,
            hasCoordinator: test.hasCoordinator ?? false,
            modelSelection: { instanceId: ProviderInstanceId.make(driver), model },
          })
          .pipe(
            Effect.match({
              onSuccess: ({ questions, settled }) => ({
                questions,
                settled,
                problems: [
                  ...problemsWith(test.expected, questions),
                  ...(test.shownQuestions === undefined ||
                  settled.toSorted().join() === (test.settled ?? []).join()
                    ? []
                    : ["wrong shown questions settled"]),
                ],
              }),
              onFailure: ({ message }) => ({ questions: [], settled: [], problems: [message] }),
            }),
            Effect.timed,
          );
        const ok = result.problems.length === 0;
        if (ok) passed++;
        results.push({
          id: test.id,
          model,
          sample,
          passed: ok,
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
    if (!summary.every(hasPassingMajority)) throw new Error("Waiting questions eval failed.");
  }, Effect.scoped),
);

if (import.meta.main)
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-waiting-questions-state-" }).pipe(
        Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
      ),
    ),
    NodeRuntime.runMain,
  );
