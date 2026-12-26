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

/** The only addresses with a key, `scheme://[login@]host[:port]/path` and `[user@]host:path`. */
const URL_FORM = /^(https?|git|ssh):\/\/(?:[^/@]*@)?([^/:@]+)(?::\d+)?\/(.*)$/i;
const SCP_FORM = /^(?![a-z0-9+.-]+:(?::|\/\/))(?:[^/:@[\]]*@)?([^/:@]+):(.*)$/i;
const HOST = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const SSH_PROGRAM =
  /^(?:(?:\/usr\/bin\/|\/usr\/local\/bin\/|\/opt\/homebrew\/bin\/)?ssh|c:[\\/]windows[\\/]system32[\\/]openssh[\\/]ssh\.exe)$/i;
/** Those that can't change where ssh goes. */
const SSH_OPTIONS =
  /^(?:[ \t]+(?:-[46qTvC]+|-i[ \t]*(?:[\p{L}\p{M}\p{N}_.~/][\p{L}\p{M}\p{N}_.~/@%+=:,-]*|(["'])[\p{L}\p{M}\p{N}_.~/][\p{L}\p{M}\p{N}_.~/\\@%+=:, -]*(?<!\\)\1)|-o[ \t]*(["']?)IdentitiesOnly=\w+\2))*[ \t]*$/u;
const MAX_SSH_CHANGES = 5;
const SETTINGS = "^(remote[.]origin[.](url|vcs)|core[.]sshcommand)$";

const isPlainSsh = (command: string) =>
  SSH_PROGRAM.test(command.replace(/\s.*$/s, "")) && SSH_OPTIONS.test(command.replace(/^\S+/, ""));

/** Public forges also answer as `www.`, and serve SSH on port 443 as `ssh.` or `altssh.`. */
const publicHostOf = (host: string) =>
  [host, host.replace(/^(?:www|ssh|altssh)\./, "")].find(
    (name) =>
      sourceControlDefinitions.findByPublicHost(name) ??
      sourceControlDefinitions.definitions.some(({ isPublicHostname }) => isPublicHostname?.(name)),
  );

const isNotInstalled = ({ cause }: ProcessRunner.ProcessSpawnError) =>
  PlatformError.isPlatformError(cause) && cause.reason._tag === "NotFound";

/**
 * The host that ssh ends up at from this one, asked as spelled because a `Host` in its config
 * matches capitals too. HTTP addresses take the same steps as SSH ones, so that both meet, whatever
 * name ssh uses for the server. Without ssh, they go where they say.
 */
const finalHostOf = Effect.fnUntraced(function* (written: string, isSsh: boolean) {
  let host = written;
  for (let changes = 0; changes <= MAX_SSH_CHANGES; changes += 1) {
    if (!HOST.test(host)) return yield* Effect.fail("T3 Code doesn't read this kind of host.");
    const publicHost = publicHostOf(host.toLowerCase());
    if (publicHost !== undefined) return publicHost;
    const next = yield* readSshHostName(host).pipe(
      Effect.catchTags({
        ProcessSpawnError: (error) =>
          !isSsh && isNotInstalled(error) ? Effect.succeed(host) : Effect.fail(error),
      }),
    );
    if (next === host) return host.toLowerCase();
    host = next;
  }
  return yield* Effect.fail("Too many SSH aliases in a row.");
});

/** Every form of an address is first spelled `https://<final host>/<path>`. */
const networkKeyOf = Effect.fnUntraced(function* (url: string, sshCommand: string) {
  const [, scheme = "ssh", host, path] =
    URL_FORM.exec(url) ?? SCP_FORM.exec(url)?.toSpliced(1, 0, "ssh") ?? [];
  if (host === undefined || path === undefined || /[?#]/.test(url)) {
    return yield* Effect.fail("T3 Code doesn't read this kind of address.");
  }
  const isSsh = scheme.toLowerCase() === "ssh";
  if (isSsh && !isPlainSsh(sshCommand)) {
    return yield* Effect.fail("Git uses another SSH command here.");
  }
  const encodedParts = path.split("/").filter((part) => part !== "");
  const parts = yield* Effect.try({
    try: () => encodedParts.map(decodeURIComponent),
    catch: () => "The path of the origin can't be decoded.",
  });
  if (
    parts.every((part) => part.toLowerCase() === ".git") ||
    parts.some((part) => /^\.\.?$|[/\\\p{Cc}]/u.test(part))
  ) {
    return yield* Effect.fail("The path of the origin names no repository.");
  }
  const repository = canonicalRepositoryPath(parts.map(encodeURIComponent).join("/"));
  const finalHost = yield* finalHostOf(host, isSsh);
  // Bitbucket Data Center has `/scm/` only in its HTTP addresses, after the path it is served at.
  // Where that is a group's name, a repository may count as another one: refusing too much is safe.
  const spelled =
    publicHostOf(finalHost) === undefined
      ? repository.replace(/^(?:.+\/)?scm\/([^/]+\/[^/]+)$/, "$1")
      : repository;
  const address = `https://${finalHost}/${spelled}`;
  const key = sourceControlDefinitions.repositoryKeyFromRemote(address);
  return sourceControlDefinitions.canonicalRepositoryKey(key);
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
    if (!/^origin\t/m.test(remotes.stdout)) return null;
    // Each setting is `<name>\n<value>\0`.
    const { code, stdout, stderr } = yield* git("config", "-z", "--get-regexp", SETTINGS);
    // 1 when nothing matches.
    if (code !== 0 && code !== 1) return yield* Effect.fail(`git config: ${stderr}`);
    const settings = `\0${stdout}`;
    if (!settings.includes("\0remote.origin.")) {
      // Git also names an `origin` that only the user's own settings mention, as for `prune`.
      const own = yield* git("config", "--local", "--get-regexp", "^remote[.]origin[.]");
      if (own.code === 1) return null;
      return yield* Effect.fail(`The origin has no address. ${own.stderr}`);
    }
    // Printed with `insteadOf` applied. Without an address, Git may print the remote's name.
    const url = /^origin\t(.+) \(fetch\)/m.exec(remotes.stdout)?.[1];
    if (
      url === undefined ||
      !/\0remote\.origin\.url\n/.test(settings) ||
      /\0remote\.origin\.(?:url\n?\0|vcs)/.test(settings)
    ) {
      return yield* Effect.fail("The origin has no address of its own.");
    }
    if (!isLocal(url, platform)) {
      // Which one counts, and that an empty one does, is as in Git.
      const sshCommand =
        environment.GIT_SSH_COMMAND ??
        [...settings.matchAll(/\0core\.sshcommand\n?([^\0]*)/g)].at(-1)?.[1] ??
        environment.GIT_SSH ??
        "ssh";
      return yield* networkKeyOf(url, sshCommand);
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
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.mapError((cause) => new RepositoryOriginUnknownError({ folder, cause })),
      );
    }),
  });
});

export const layer = Layer.effect(RepositoryOrigin, make).pipe(Layer.provide(ProcessRunner.layer));
