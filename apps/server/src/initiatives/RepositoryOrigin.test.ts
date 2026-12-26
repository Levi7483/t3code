import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { gitConfig, makeFolder } from "../../testkit/InitiativeLinearHarness.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as RepositoryOrigin from "./RepositoryOrigin.ts";

const layerOrigin = RepositoryOrigin.layer.pipe(Layer.provide(ProcessRunner.layer));

/** What a folder answers: its key, null, or "unknown" when that can't be told. */
const keyOf = (folder: string) =>
  RepositoryOrigin.RepositoryOrigin.pipe(
    Effect.flatMap((origins) => origins.keyOf(folder)),
    Effect.catchTags({ RepositoryOriginUnknownError: () => Effect.succeed("unknown") }),
  );

/** The `HostName` of each `Host` in the SSH config the test runs with. */
const sshHostNames = new Map([
  ["github.com-work", "github.com"],
  ["github.com-443", "ssh.github.com"],
  ["github.com-mirror", "git.example.com"],
  ["gitlab.com-443", "altssh.gitlab.com"],
  ["gitlab.example.com-work", "gitlab.example.com"],
  ["code.example.com-work", "code.example.com"],
  ["code.example.com", "ssh.code.internal"],
  ["build-box", "192.0.2.7"],
  ["build.example.com", "192.0.2.7"],
  ["a.example.com", "b.example.com"],
  ["b.example.com", "a.example.com"],
  ["dash.example.com", "-oops.example.com"],
  ["exits-later", "exits.example.com"],
]);
/** Hosts for which `ssh -G` doesn't name a host. */
const sshWithoutAnswer = {
  exits: "exits.example.com",
  hangs: "hangs.example.com",
  silent: "silent.example.com",
  notInstalled: "not-installed.example.com",
  notAllowed: "not-allowed.example.com",
};
const publicHosts = new Set(["github.com", "gitlab.com"]);

/**
 * Answers `ssh -G` from `sshHostNames`, never from this computer's SSH config. Being asked about a
 * public host, or anything but a host with at most a login name, fails the test.
 */
const layerSshConfig = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command) || command.command !== "ssh") {
        return spawner.spawn(command);
      }
      const asked = String(command.args.at(-1));
      const host = /^(?:[^-:@][^:@]*@)?([a-z0-9][a-z0-9.-]*)$/i.exec(asked)?.[1]?.toLowerCase();
      if (host === sshWithoutAnswer.notInstalled || host === sshWithoutAnswer.notAllowed) {
        return Effect.fail(
          PlatformError.systemError({
            _tag: host === sshWithoutAnswer.notInstalled ? "NotFound" : "PermissionDenied",
            module: "ChildProcess",
            method: "spawn",
          }),
        );
      }
      const hangs = host === sshWithoutAnswer.hangs;
      const exitCode = hangs
        ? Effect.never
        : Effect.succeed(ChildProcessSpawner.ExitCode(host === sshWithoutAnswer.exits ? 255 : 0));
      const stdout = () => {
        if (host === undefined || publicHosts.has(host)) {
          return Stream.die(new Error(`ssh must not be asked about ${asked}`));
        }
        if (hangs)
          return Stream.fromEffect(TestClock.adjust("1 minute")).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
          );
        const hostName =
          host === sshWithoutAnswer.silent ? "" : `hostname ${sshHostNames.get(host) ?? host}\n`;
        return Stream.encodeText(Stream.make(`user git\n${hostName}port 22\n`));
      };
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
          isRunning: Effect.succeed(hangs),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: stdout(),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    });
  }),
);

it.effect("two folders have one key exactly when they have the same origin", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // The temporary folder itself is behind a link on macOS.
    const home = yield* fs.realPath((yield* makeFolder(null)).folder);
    const at = (...parts: ReadonlyArray<string>) => path.join(home, ...parts);

    const repository = Effect.fn("repository")(function* (name: string, config: string) {
      const git = at(name, ".git");
      yield* fs.makeDirectory(path.join(git, "objects"), { recursive: true });
      yield* fs.makeDirectory(path.join(git, "refs"));
      yield* fs.writeFileString(path.join(git, "HEAD"), "ref: refs/heads/main\n");
      yield* fs.writeFileString(path.join(git, "config"), config);
      return at(name);
    });
    const cloneOf = (name: string, origin: string) =>
      repository(name, gitConfig.remotes({ origin }));
    /** A worktree at another depth than its repository, as `git worktree add` leaves it. */
    const worktreeOf = Effect.fn("worktreeOf")(function* (name: string) {
      const administration = at(name, ".git", "worktrees", "wt");
      const worktree = at("worktrees", "deeper", name);
      yield* fs.makeDirectory(administration, { recursive: true });
      yield* fs.makeDirectory(path.join(worktree, "src"), { recursive: true });
      yield* fs.writeFileString(path.join(administration, "HEAD"), "ref: refs/heads/other\n");
      yield* fs.writeFileString(path.join(administration, "commondir"), "../..\n");
      yield* fs.writeFileString(path.join(administration, "gitdir"), `${worktree}/.git\n`);
      yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${administration}\n`);
      return worktree;
    });
    const insideOf = (folder: string) =>
      Effect.as(
        fs.makeDirectory(path.join(folder, "packages", "ui"), { recursive: true }),
        path.join(folder, "packages", "ui"),
      );

    const upstream = "https://github.com/acme/web.git";
    const https = yield* cloneOf("https", upstream);
    const fork = gitConfig.remotes({ origin: "https://github.com/me/web.git", upstream });
    const source = yield* repository("source", gitConfig.noRemote);
    const other = yield* repository("other", gitConfig.noRemote);
    yield* fs.symlink(source, at("link"));
    const relative = yield* cloneOf("relative", "../source");
    const relativeWorktree = yield* worktreeOf("relative");
    const outside = yield* insideOf(at("outside"));

    const groups = {
      "on a forge": [
        https,
        yield* cloneOf("without .git", "https://github.com/acme/web"),
        yield* cloneOf("ssh", "ssh://git@github.com/acme/web.git"),
        yield* cloneOf("scp", "git@github.com:acme/web.git"),
        yield* cloneOf("ssh alias", "git@github.com-work:acme/web.git"),
        yield* cloneOf("ssh alias over 443", "git@github.com-443:acme/web.git"),
        yield* cloneOf("ssh over 443", "ssh://git@ssh.github.com:443/acme/web.git"),
        yield* cloneOf("credentials", "https://me:origin-secret@GitHub.com/acme/web.git"),
        yield* insideOf(https),
        yield* worktreeOf("https"),
        at("worktrees", "deeper", "https", "src"),
      ],
      "behind an alias of another host": [
        yield* cloneOf("other ssh alias", "git@github.com-mirror:acme/web.git"),
        yield* cloneOf("the other host", "https://git.example.com/acme/web.git"),
      ],
      "on another public forge": [
        yield* cloneOf("gitlab", "https://gitlab.com/acme/web.git"),
        yield* cloneOf("gitlab over 443", "git@altssh.gitlab.com:acme/web.git"),
        yield* cloneOf("gitlab alias over 443", "git@gitlab.com-443:acme/web.git"),
      ],
      "on a private forge": [
        yield* cloneOf("private", "https://gitlab.example.com/acme/web.git"),
        yield* cloneOf("private ssh", "git@gitlab.example.com:acme/web.git"),
        yield* cloneOf("private alias", "git@gitlab.example.com-work:acme/web.git"),
        yield* cloneOf("private login", "https://me:origin-secret@gitlab.example.com/acme/web.git"),
      ],
      "on a private forge with another name for ssh": [
        yield* cloneOf("renamed", "https://code.example.com/acme/web.git"),
        yield* cloneOf("renamed ssh", "ssh://git@code.example.com/acme/web.git"),
        yield* cloneOf("renamed alias", "git@code.example.com-work:acme/web.git"),
      ],
      "on a private forge that ssh reaches by its address": [
        yield* cloneOf("address", "https://build.example.com/acme/web.git"),
        yield* cloneOf("address ssh", "git@build.example.com:acme/web.git"),
        yield* cloneOf("address alias", "git@build-box:acme/web.git"),
      ],
      "behind aliases that name each other": [
        yield* cloneOf("loop", "https://a.example.com/acme/web.git"),
        yield* cloneOf("loop ssh", "git@a.example.com:acme/web.git"),
        yield* cloneOf("loop other", "https://b.example.com/acme/web.git"),
        yield* cloneOf("loop other ssh", "git@b.example.com:acme/web.git"),
      ],
      "where ssh names no host": [
        yield* cloneOf("silent", `https://${sshWithoutAnswer.silent}/acme/web.git`),
        yield* cloneOf("silent ssh", `git@${sshWithoutAnswer.silent}:acme/web.git`),
      ],
      "where ssh is not installed": [
        yield* cloneOf("not installed", `https://${sshWithoutAnswer.notInstalled}/acme/web.git`),
        yield* cloneOf("not installed ssh", `git@${sshWithoutAnswer.notInstalled}:acme/web.git`),
      ],
      "whose HostName looks like an option": [
        yield* cloneOf("dash", "https://dash.example.com/acme/web.git"),
        yield* cloneOf("dash ssh", "git@dash.example.com:acme/web.git"),
      ],
      "whose host looks like an option": [
        yield* cloneOf("dash host", "git@-oops.example.org:acme/web.git"),
      ],
      "another on it": [yield* cloneOf("docs", "https://github.com/acme/docs.git")],
      "a fork": [
        yield* repository("fork", fork),
        yield* cloneOf("clone of the fork", "git@github.com:me/web.git"),
      ],
      "a local folder": [
        yield* cloneOf("absolute", source),
        relative,
        yield* cloneOf("file", `file://${source}`),
        yield* cloneOf("through a link", at("link")),
        yield* insideOf(relative),
        relativeWorktree,
        path.join(relativeWorktree, "src"),
      ],
      "another local folder": [yield* cloneOf("of other", other)],
      "a folder that is gone": [
        yield* cloneOf("gone", at("gone-source")),
        yield* cloneOf("gone relative", "../gone-source"),
        yield* cloneOf("gone file", `file://${at("gone-source")}`),
      ],
      "another that is gone": [yield* cloneOf("gone other", at("gone-other"))],
    };
    const found = new Map<string | null, Array<string>>();
    for (const folder of Object.values(groups).flat()) {
      const key = yield* keyOf(folder);
      found.set(key, [...(found.get(key) ?? []), path.relative(home, folder)]);
    }
    expect([...found.values()]).toEqual(
      Object.values(groups).map((folders) => folders.map((folder) => path.relative(home, folder))),
    );
    expect(yield* keyOf(https)).toBe(normalizeGitRemoteUrl(upstream));

    const answers: ReadonlyArray<readonly [folder: string, key: string | null]> = [
      [yield* repository("only upstream", gitConfig.remotes({ upstream })), null],
      [yield* repository("only another", gitConfig.remotes({ backup: upstream })), null],
      [source, null],
      [outside, null],
      [at("missing"), "unknown"],
      [yield* cloneOf("malformed", "file://[oops/source"), "unknown"],
      [yield* cloneOf("malformed escape", "file:///oops%zz"), "unknown"],
      [yield* cloneOf("exits", `https://${sshWithoutAnswer.exits}/acme/web.git`), "unknown"],
      [yield* cloneOf("exits ssh", `git@${sshWithoutAnswer.exits}:acme/web.git`), "unknown"],
      [yield* cloneOf("exits later", "git@exits-later:acme/web.git"), "unknown"],
      [yield* cloneOf("hangs", `git@${sshWithoutAnswer.hangs}:acme/web.git`), "unknown"],
      [yield* cloneOf("not allowed", `git@${sshWithoutAnswer.notAllowed}:acme/web.git`), "unknown"],
      [yield* repository("broken", gitConfig.broken), "unknown"],
      [yield* repository("broken remotes", gitConfig.brokenRemotes), "unknown"],
    ];
    for (const [folder, key] of answers) {
      expect([folder, yield* keyOf(folder)]).toEqual([folder, key]);
    }

    // Nothing is remembered from the first time.
    yield* fs.writeFileString(path.join(https, ".git", "config"), gitConfig.originOf("acme/docs"));
    expect(yield* keyOf(https)).toBe(yield* keyOf(at("docs")));
    yield* fs.writeFileString(path.join(https, ".git", "config"), gitConfig.noRemote);
    expect(yield* keyOf(https)).toBeNull();
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerOrigin.pipe(Layer.provideMerge(layerSshConfig), Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

it.effect("without a working Git, no folder is said to have no origin", () =>
  Effect.gen(function* () {
    const folders = [yield* makeFolder(gitConfig.origin), yield* makeFolder(null)];
    for (const { folder } of folders) expect(yield* keyOf(folder)).toBe("unknown");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerOrigin.pipe(
        Layer.provideMerge(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                }),
              ),
            ),
          ),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
