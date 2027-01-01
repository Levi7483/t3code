#!/usr/bin/env node
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Command from "effect/cli/Command";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { judgmentCommand } from "../shared/judgment.ts";
import { cases } from "./cases.ts";

const numbers = [12, 13];
export const passes = (
  yes: readonly number[],
  decisions: ReadonlyArray<{ number: number; verdict: "yes" | "no" | "unsure" }>,
) =>
  decisions.length === numbers.length &&
  numbers.every((number) =>
    decisions.some((d) => d.number === number && (d.verdict === "yes") === yes.includes(number)),
  );
const command = judgmentCommand(
  "merge-instruction",
  cases,
  (test, generation, cwd, modelSelection) =>
    generation
      .judgeMergeInstruction({
        cwd,
        modelSelection,
        instruction: test.instruction,
        context: test.context ?? [],
        previous: "",
        automatic: false,
        later: test.later ?? [],
        pullRequests: numbers.map((number) => ({
          number,
          host: "github.com",
          repository: "acme/app",
          expectedBaseBranch: "main",
          expectedHeadSha: number.toString(16).padStart(40, "0"),
        })),
      })
      .pipe(
        Effect.match({
          onSuccess: ({ decisions }) => ({ passed: passes(test.yes, decisions), decisions }),
          onFailure: () => ({ passed: false, decisions: null }),
        }),
      ),
);

if (import.meta.main)
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-instruction-state-" }).pipe(
        Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
      ),
    ),
    NodeRuntime.runMain,
  );
