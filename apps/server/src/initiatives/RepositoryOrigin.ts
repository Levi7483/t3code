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
     * outside a repository. Asks Git every time, and fails when it can't tell.
     */
    readonly keyOf: (folder: string) => Effect.Effect<string | null, RepositoryOriginUnknownError>;
  }
>()("t3/initiatives/RepositoryOrigin") {}

const isFileUrl = (url: string) => /^file:\/\//i.test(url);
/** Git reads `host:path` as an address only when the colon comes before any slash. */
const isLocal = (url: string) =>
  isFileUrl(url) || /^[a-z]:[\\/]/i.test(url) || !/^[^\\/]*:/.test(url);

/** The host and path of `scheme://[login@]host[:port]/path`, and of `[user@]host:path`. */
const URL_FORM = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*@)?(\[[^\]]+\]|[^:/?#]+)(?::\d*)?(.*)$/is;
const SCP_FORM = /^(?:[^/@:]*@)?(\[[^\]]+\]|[^@:/]+):(.*)$/s;
/** A leading `-` would be read by ssh as an option. */
const SSH_CAN_LOOK_UP = /^[a-z0-9_][a-z0-9._-]*$/;
const IPV6 = /^[0-9a-f:.]*:[0-9a-f:.]*$/;
const MAX_SSH_CHANGES = 5;

/** Public forges also answer as `www.`, and serve SSH on port 443 as `ssh.` or `altssh.`. */
const publicHostOf = (host: string) =>
  [host, host.replace(/^(?:www|ssh|altssh)\./, "")].find((name) =>
    sourceControlDefinitions.findByPublicHost(name),
  );

const hostOf = (written: string) => written.toLowerCase().replace(/\.+$/, "");

/** Where ssh goes for this host, or the host itself when ssh names no other. */
const nextHostOf = Effect.fnUntraced(function* (host: string) {
  if (!SSH_CAN_LOOK_UP.test(host)) return host;
  const next = hostOf((yield* readSshHostName(host)) ?? host);
  if (IPV6.test(next)) return `[${next}]`;
  return SSH_CAN_LOOK_UP.test(next) ? next : host;
});

/**
 * The host that ssh ends up at from this one. HTTPS addresses take the same steps as SSH ones, so
 * that both meet, whatever name ssh uses for the server.
 */
const finalHostOf = Effect.fnUntraced(function* (written: string) {
  const seen: Array<string> = [];
  let host = hostOf(written);
  while (true) {
    const publicHost = publicHostOf(host);
    if (publicHost !== undefined) return publicHost;
    // Every host of a loop has to give the same answer.
    const loop = seen.indexOf(host);
    if (loop !== -1) return seen.slice(loop).toSorted()[0]!;
    const next = yield* nextHostOf(host);
    if (next === host) return host;
    seen.push(host);
    if (seen.length > MAX_SSH_CHANGES) return yield* Effect.fail("Too many SSH aliases in a row.");
    host = next;
  }
});

/** Every form of an address is first spelled `https://<final host>/<path>`. */
const networkKeyOf = Effect.fnUntraced(function* (written: string) {
  // Git also takes a port in scp form, as `[user@host:port]:path`.
  const url = written.trim().replace(/^(?:[^/@:[]*@)?\[(?:[^\]@]*@)?([^\]:@]+)(?::\d+)?\]:/, "$1:");
  const [, host, rest = ""] = URL_FORM.exec(url) ?? SCP_FORM.exec(url) ?? [];
  // `helper::address` starts with the name of a Git helper, not with a host.
  if (host === undefined || /^[a-z0-9+.-]+::/i.test(url)) {
    return sourceControlDefinitions.repositoryKeyFromRemote(url);
  }
  // Only HTTP ends a path at `?` or `#`. A `%` that escapes nothing stands for itself.
  const path = (/^https?:/i.test(url) ? rest.replace(/[?#].*$/s, "") : rest)
    .replace(/%(?![0-9a-f]{2})/gi, "%25")
    .replace(/[?#]/g, encodeURIComponent)
    .split("/")
    .filter((part) => part !== "")
    .join("/");
  const spelling = `https://${yield* finalHostOf(host)}/${canonicalRepositoryPath(path)}`;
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
      return yield* networkKeyOf(url).pipe(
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
