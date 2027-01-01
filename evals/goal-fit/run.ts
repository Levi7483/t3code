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
const command = judgmentCommand("goal-fit", cases, (test, generation, cwd, modelSelection) =>
  generation
    .judgeGoalFit({
      cwd,
      goal: test.goal,
      title: test.title,
      description: test.description,
      board: test.board ?? null,
      modelSelection,
    })
    .pipe(
      Effect.match({
        onSuccess: ({ inside, reason }) => ({ passed: inside === test.inside, inside, reason }),
        onFailure: ({ message }) => ({ passed: false, inside: null, reason: message }),
      }),
    ),
);

if (import.meta.main)
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-goal-fit-state-" }).pipe(
        Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
      ),
    ),
    NodeRuntime.runMain,
  );
