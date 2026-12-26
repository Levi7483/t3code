/**
 * Which repository a folder is in, for linking a Linear project and for blocking writes to it: two
 * folders are in the same repository when they have the same `origin`. `RepositoryIdentityResolver`
 * answers another question, which repository to show, so it may prefer `upstream` and cache.
 */
import { canonicalRepositoryPath } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { readSshHostName } from "../project/RepositoryIdentityResolver.ts";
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
     * outside a repository. Asks Git every time, and fails when it can't tell, also which server
     * the `origin` is on: a wrong key would let a write to a linked project through.
     */
    readonly keyOf: (folder: string) => Effect.Effect<string | null, RepositoryOriginUnknownError>;
  }
>()("t3/initiatives/RepositoryOrigin") {}

const isFileUrl = (url: string) => /^file:\/\//i.test(url);
/**
 * Git reads `host:path` as an address only when the colon comes before any slash, and `c:` as a
 * drive only on Windows.
 */
const isLocal = (url: string, platform: NodeJS.Platform) =>
  isFileUrl(url) || (platform === "win32" && /^[a-z]:/i.test(url)) || !/^[^\\/]*:/.test(url);

/** The addresses Git reads itself: the first group for those that don't go through ssh. */
const URL_FORM =
  /^(?:(https?|ftps?|git)|ssh|git\+ssh|ssh\+git):\/\/(?:[^/?#]*@)?(\[[^\]]+\]|[^:/?#]+)(?::\d*)?(\/.*)$/is;
/** `[user@]host:path`. After `scheme://` or `helper::`, another program decides where it goes. */
const SCP_FORM = /^(?![a-z0-9+.-]+:(?::|\/\/))(?:[^/@:]*@)?(\[[^\]]+\]|[^@:/]+):(.*)$/is;
/** Also for what ssh answers. Git decodes a `%`, and ssh reads a leading `-` as an option. */
const USABLE_HOST = /^(?!-)[^\s\p{Cc}\uFFFD%/\\?#@]+$/u;
/** `ssh`, with only options that can't change where it goes. */
const PLAIN_SSH =
  /^(?:[\w.~/@%+:,-]*\/)?ssh(?:\.exe)?(?:[ \t]+(?:-[46qTvC]+|-i[ \t]+[\w.~/][\w.~/@%+=:,-]*|-o[ \t]+IdentitiesOnly=\w+))*[ \t]*$/;
const MAX_SSH_CHANGES = 5;

/** Public forges also answer as `www.`, and serve SSH on port 443 as `ssh.` or `altssh.`. */
const publicHostOf = (host: string) =>
  [host, host.replace(/^(?:www|ssh|altssh)\./, "")].find(
    (name) =>
      sourceControlDefinitions.findByPublicHost(name) ??
      sourceControlDefinitions.definitions.some(({ isPublicHostname }) => isPublicHostname?.(name)),
  );

const hostOf = (written: string) => written.toLowerCase().replace(/\.+$/, "");

const isNotInstalled = ({ cause }: ProcessRunner.ProcessSpawnError) =>
  PlatformError.isPlatformError(cause) && cause.reason._tag === "NotFound";

/**
 * The host that ssh ends up at from this one, asked as written: a `Host` in its config matches
 * capitals too. Other addresses take the same steps as SSH ones, so that both meet, whatever name
 * ssh uses for the server. Without ssh, they go where they say.
 */
const finalHostOf = Effect.fnUntraced(function* (
  written: string,
  sshCommand: Effect.Effect<string, ProcessRunner.ProcessRunError | string> | null,
) {
  const seen: Array<string> = [];
  let host = written;
  while (true) {
    const name = hostOf(host);
    const publicHost = publicHostOf(name);
    if (publicHost !== undefined) return publicHost;
    // Every host of a loop has to give the same answer.
    const loop = seen.indexOf(host);
    if (loop !== -1) return seen.slice(loop).toSorted()[0]!;
    if (!USABLE_HOST.test(host)) {
      return yield* Effect.fail("ssh can't be asked about this host.");
    }
    if (seen.length === 0 && sshCommand !== null && !PLAIN_SSH.test(yield* sshCommand)) {
      return yield* Effect.fail("Git uses another SSH command here.");
    }
    const next = yield* readSshHostName(host).pipe(
      Effect.map(hostOf),
      Effect.catchTags({
        ProcessSpawnError: (error) =>
          sshCommand === null && isNotInstalled(error) ? Effect.succeed(name) : Effect.fail(error),
      }),
    );
    if (next === host) return name;
    seen.push(host);
    if (seen.length > MAX_SSH_CHANGES) return yield* Effect.fail("Too many SSH aliases in a row.");
    host = next;
  }
});

/** Every form of an address is first spelled `https://<final host>/<path>`. */
const networkKeyOf = Effect.fnUntraced(function* (
  written: string,
  sshCommand: Effect.Effect<string, ProcessRunner.ProcessRunError | string>,
) {
  // Git also takes a port in scp form, as `[user@host:port]:path`.
  const url = written.trim().replace(/^(?:[^/@:[]*@)?\[(?:[^\]@]*@)?([^\]:@]+)(?::\d+)?\]:/, "$1:");
  const [, scheme, urlHost, urlPath] = URL_FORM.exec(url) ?? [];
  const [, host = urlHost, rest = urlPath] = SCP_FORM.exec(url) ?? [];
  if (host === undefined || rest === undefined) {
    return yield* Effect.fail("T3 Code can't tell which server the origin is on.");
  }
  // Only HTTP ends a path at `?` or `#`. A `%` that escapes nothing stands for itself.
  const parts = (/^http/i.test(scheme ?? "") ? rest.replace(/[?#].*$/s, "") : rest)
    .replace(/%(?![0-9a-f]{2})/gi, "%25")
    .replace(/[?#]/g, encodeURIComponent)
    .split("/")
    .filter((part) => part !== "");
  if (parts.every((part) => [".", "..", ".git"].includes(part))) {
    return yield* Effect.fail("The origin names no repository.");
  }
  const finalHost = yield* finalHostOf(
    host.replace(/^\[|\]$/g, ""),
    scheme === undefined ? sshCommand : null,
  );
  const authority = finalHost.includes(":") ? `[${finalHost}]` : finalHost;
  const spelling = `https://${authority}/${canonicalRepositoryPath(parts.join("/"))}`;
  return sourceControlDefinitions.canonicalRepositoryKey(
    sourceControlDefinitions.repositoryKeyFromRemote(
      URL.canParse(spelling) ? new URL(spelling).href : spelling,
    ),
  );
});

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;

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
    if (!isLocal(url, platform)) {
      // Which one counts, and that an empty one does, is as in Git.
      const sshCommand = Effect.gen(function* () {
        if (environment.GIT_SSH_COMMAND !== undefined) return environment.GIT_SSH_COMMAND;
        const config = yield* git("config", "--get", "core.sshCommand");
        if (config.code === 0) return config.stdout.replace(/\r?\n$/, "");
        if (config.code !== 1) return yield* Effect.fail(`git config: ${config.stderr}`);
        return environment.GIT_SSH ?? "ssh";
      });
      return yield* networkKeyOf(url, sshCommand).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      );
    }

    let target = url;
    if (isFileUrl(url)) {
      const fileUrl = url.replace(/[?#]/g, encodeURIComponent);
      if (!URL.canParse(fileUrl)) return yield* Effect.fail("The origin is not a valid file URL.");
      target = yield* path.fromFileUrl(new URL(fileUrl));
    }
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
