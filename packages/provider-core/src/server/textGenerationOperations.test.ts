import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});

describe("merge instruction", () => {
  const yes = { number: 1, verdict: "yes" };
  it.each([
    ["exact", JSON.stringify({ decisions: [yes] }), true],
    ["missing", '{"decisions":[]}', false],
    ["duplicate", JSON.stringify({ decisions: [yes, yes] }), false],
    ["other", JSON.stringify({ decisions: [{ ...yes, number: 2 }] }), false],
    ["invalid", '{"decisions":[{"number":1,"verdict":"sure"}]}', false],
    ["fragment", 'No. {"decisions":[{"number":1,"verdict":"yes"}]}', false],
  ] as const)("accepts only complete judgments: %s", async (_, raw, ok) => {
    const service = fromRunner("test", (request) => {
      expect(request.investigate).toBeUndefined();
      expect(request.prompt).toContain("merge them");
      expect(request.prompt).toContain("don't merge #2");
      return decodeJsonReply(request, "test", raw);
    });
    const result = await service
      .judgeMergeInstruction({
        cwd: "/w",
        modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
        instruction: "merge them",
        previous: "status",
        context: ["#1 is ready."],
        automatic: false,
        later: ["don't merge #2"],
        pullRequests: [
          {
            number: 1,
            repository: "acme/web",
            host: "github.com",
            expectedHeadSha: "a".repeat(40),
            expectedBaseBranch: "main",
          },
        ],
      })
      .pipe(Effect.option, Effect.runPromise);
    expect(result._tag).toBe(ok ? "Some" : "None");
  });
});
