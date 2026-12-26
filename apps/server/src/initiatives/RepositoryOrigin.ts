/**
 * Which repository a folder is in, for linking a Linear project and for blocking writes to it: two
 * folders are in the same repository when they have the same `origin`. `RepositoryIdentityResolver`
 * answers another question, which repository to show, so it may prefer `upstream` and cache.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { sshResolvedRemoteUrl } from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { explicitBareRepositoryEnv, unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";

export class RepositoryOriginUnknownError extends Schema.TaggedError<RepositoryOriginUnknownError>()(
  "RepositoryOriginUnknownError",
  { folder: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not tell which repository a folder is in.";
  }
}

export class RepositoryOrigin extends Context.Service<
  RepositoryOrigin,
  {
    /**
     * Equal for two folders exactly when they have the same `origin`. Null without an `origin` or
     * outside a repository. Asks Git every time, and fails when it can't tell.
     */
    readonly keyOf: (folder: string) => Effect.Effect<string | null, RepositoryOriginUnknownError>;
  }
>()("t3/initiatives/RepositoryOrigin") {}

const isFileUrl = (url: string) => /^file:\/\//i.test(url);
/** Git reads `host:path` as an address only when the colon comes before any slash. */
const isLocal = (url: string) =>
  isFileUrl(url) || /^[a-z]:[\\/]/i.test(url) || !/^[^\\/]*:/.test(url);

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;

  const has = (folder: string, name: string) => {
    const target = path.join(folder, name);
    // A link counts even when what it points to is gone.
    return fileSystem.readLink(target).pipe(
      Effect.as(true),
      Effect.catch(() => fileSystem.exists(target)),
    );
  };

  /** Whether nothing in or above this folder looks like a repository. */
  const isOutsideRepository = Effect.fnUntraced(function* (start: string) {
    let folder = start;
    while (!(yield* has(folder, ".git")) && !(yield* has(folder, "HEAD"))) {
      const parent = path.dirname(folder);
      if (parent === folder) return true;
      folder = parent;
    }
    return false;
  });

  const readKey = Effect.fnUntraced(function* (folder: string) {
    // Fails for a missing folder.
    const start = yield* fileSystem.realPath(folder);
    // Git opens a bare repository only when it is named.
    const gitDir = (yield* has(start, "HEAD")) ? ["--git-dir=."] : [];
    const git = (...args: ReadonlyArray<string>) =>
      processRunner.run({
        command: "git",
        args: ["-C", start, ...gitDir, ...args],
        env: {
          ...unsetInheritedRepositoryEnv(process.env, platform),
          ...explicitBareRepositoryEnv(process.env, platform),
        },
      });

    const remotes = yield* git("remote", "-v");
    if (remotes.code !== 0) {
      return (yield* isOutsideRepository(start))
        ? null
        : yield* Effect.fail(`git remote: ${remotes.stderr}`);
    }
    const url = /^origin\t(.+) \(fetch\)/m.exec(remotes.stdout)?.[1];
    if (url === undefined) return null;
    if (!isLocal(url)) {
      const resolvedUrl = yield* sshResolvedRemoteUrl(url).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      );
      return sourceControlDefinitions.repositoryKeyFromRemote(resolvedUrl);
    }

    let target = isFileUrl(url)
      ? yield* path.fromFileUrl(new URL(url.replace(/[?#]/g, encodeURIComponent)))
      : url;
    if (!path.isAbsolute(target)) {
      const folders = yield* git(
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--show-toplevel",
      );
      if (folders.code !== 0) return yield* Effect.fail(`git rev-parse: ${folders.stderr}`);
      const [common = "", topLevel = ""] = folders.stdout.split(/\r?\n/);
      // Every worktree shares the main one's `origin`, so it counts from there.
      const root = path.basename(common) === ".git" ? path.dirname(common) : topLevel;
      target = path.join(root, target);
    }
    const resolved = path.resolve(target);
    return yield* fileSystem
      .realPath(resolved)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(resolved)));
  });

  return RepositoryOrigin.of({
    keyOf: Effect.fn("RepositoryOrigin.keyOf")(function* (folder) {
      return yield* readKey(folder).pipe(
        Effect.mapError((cause) => new RepositoryOriginUnknownError({ folder, cause })),
      );
    }),
  });
});

export const layer = Layer.effect(RepositoryOrigin, make).pipe(Layer.provide(ProcessRunner.layer));
