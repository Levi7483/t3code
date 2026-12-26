import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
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

/**
 * The `HostName` of each `Host` in the SSH config the test runs with. As in ssh, a `Host` matches
 * only the name as it was typed, capitals included.
 */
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
  ["_work", "gitlab.example.com"],
  ["ip6-box", "2001:db8::7"],
  ["azure-work", "ssh.dev.azure.com"],
  ["Work", "gitlab.example.com"],
  ["w", "gitlab.example.com"],
  ["company+work", "gitlab.example.com"],
  [".work", "gitlab.example.com"],
  ["a,b", "gitlab.example.com"],
  ["~x", "gitlab.example.com"],
  ["büro", "gitlab.example.com"],
  ["hub+work", "github.com"],
  ["two-words", "two words"],
  ["to-silent", "silent.example.com"],
  ["to-dash", "-oops.example.com"],
]);
/** An address that ssh leads from host to host, this many times, until it gets to `last`. */
const afterChanges = (changes: number, last: string, mark = ".") => {
  const step = (number: number) =>
    `step${number}${mark}of${changes}.to.${last.replaceAll(":", "-")}`;
  for (let number = 1; number <= changes; number += 1) {
    sshHostNames.set(step(number), number === changes ? last : step(number + 1));
  }
  return `git@${step(1)}:acme/web.git`;
};
/** This many hosts that lead from one to the next, and from the last to the first. */
const loopOf = (size: number) => {
  const host = (number: number) => `loop${number % size}.of${size}.example.com`;
  return Array.from({ length: size }, (_, number) => {
    sshHostNames.set(host(number), host(number + 1));
    return `git@${host(number)}:acme/web.git`;
  });
};
/** Hosts for which `ssh -G` doesn't name a host. */
const sshWithoutAnswer = {
  exits: "exits.example.com",
  hangs: "hangs.example.com",
  silent: "silent.example.com",
  notInstalled: "not-installed.example.com",
  notAllowed: "not-allowed.example.com",
};
const PUBLIC_HOST =
  /^(?:(?:www\.|ssh\.)?github\.com|(?:www\.|altssh\.)?gitlab\.com|(?:.+\.)?dev\.azure\.com|.+\.visualstudio\.com)\.?$/i;

/**
 * Answers `ssh -G` from `sshHostNames`, never from this computer's SSH config. Being asked about a
 * public host, or given a password or something that ssh would read as an option, fails the test.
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
      const host = /^(?!-)(?:[^:@]*@)?([^-@][^@]*)$/s.exec(asked)?.[1];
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
        if (host === undefined || PUBLIC_HOST.test(host)) {
          return Stream.die(new Error(`ssh must not be asked about ${asked}`));
        }
        if (hangs)
          return Stream.fromEffect(TestClock.adjust("1 minute")).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
          );
        const hostName =
          host === sshWithoutAnswer.silent
            ? ""
            : `hostname ${sshHostNames.get(host) ?? host.toLowerCase()}\n`;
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
    const clonesOf = (name: string, ...origins: ReadonlyArray<string>) =>
      Effect.forEach(origins, (origin, index) => cloneOf(`${name} ${index}`, origin));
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
    /** A clone whose own Git config names the command to use for SSH. */
    const withSshCommand = (name: string, command: string, origin: string) =>
      repository(
        name,
        `${gitConfig.remotes({ origin })}[core]\n\tsshCommand = ${JSON.stringify(command)}\n`,
      );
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
        yield* cloneOf("dotted", "https://github.com./acme/web.git"),
        yield* cloneOf("www", "https://www.github.com/acme/web.git"),
        yield* cloneOf("five changes", afterChanges(5, "github.com")),
        yield* cloneOf("ssh alias with a plus", "git@hub+work:acme/web.git"),
        yield* withSshCommand(
          "other command",
          "ssh -F other-config",
          "git@github.com:acme/web.git",
        ),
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
        ...(yield* clonesOf(
          "private form",
          "http://gitlab.example.com/acme/web.git",
          "git://gitlab.example.com/acme/web.git",
          "ssh://git@gitlab.example.com/acme/web.git",
          "ssh://gitlab.example.com/acme/web.git",
          "git+ssh://git@gitlab.example.com/acme/web.git",
          "ssh+git://git@gitlab.example.com/acme/web.git",
          "gitlab.example.com:acme/web.git",
          "git@gitlab.example.com:/acme/web.git",
          "gitlab.example.com:/acme/web.git",
        )),
        ...(yield* clonesOf(
          "private spelling",
          "https://gitlab.example.com:8443/acme/web.git",
          "http://gitlab.example.com:8080/acme/web.git",
          "ssh://git@gitlab.example.com:2222/acme/web.git",
          "git+ssh://git@gitlab.example.com:2222/acme/web.git",
          "git://gitlab.example.com:9418/acme/web.git",
          "http://me:origin-secret@gitlab.example.com/acme/web.git",
          "ssh://git:origin-secret@gitlab.example.com/acme/web.git",
          "https://gitlab.example.com/acme/web",
          "git@gitlab.example.com:acme/web",
          "https://gitlab.example.com/acme/web/",
          "https://gitlab.example.com/acme/web.git/",
          "ssh://git@gitlab.example.com/acme/web.git/",
          "git@gitlab.example.com:acme/web.git/",
          "https://gitlab.example.com//acme//web.git",
          "ssh://git@gitlab.example.com//acme/web.git",
          "git@gitlab.example.com:acme//web.git",
          "git@gitlab.example.com://acme/web.git",
          "HTTPS://GitLab.Example.com/Acme/Web.git",
          "SSH://git@GitLab.Example.com/Acme/Web.git",
          "git@GitLab.Example.com:Acme/Web.git",
          "https://gitlab.example.com./acme/web.git",
          "ssh://git@gitlab.example.com./acme/web.git",
          "git@gitlab.example.com.:acme/web.git",
        )),
        ...(yield* clonesOf(
          "private alias form",
          "gitlab.example.com-work:acme/web.git",
          "git@gitlab.example.com-work:/acme/web.git",
          "ssh://git@gitlab.example.com-work/acme/web.git",
          "ssh://gitlab.example.com-work/acme/web",
          "git+ssh://git@gitlab.example.com-work/acme/web.git",
          "ssh+git://git@gitlab.example.com-work:2222/acme/web.git",
          "git@_work:acme/web.git",
          "_work:acme/web.git",
          "ssh://git@_work/acme/web.git",
          afterChanges(5, "gitlab.example.com"),
          "git@Work:acme/web.git",
          "ssh://git@Work/acme/web.git",
          "git@company+work:acme/web.git",
          "ssh://git@company+work/acme/web.git",
          "git@.work:acme/web.git",
          "git@a,b:acme/web.git",
          "git@~x:acme/web.git",
          "git@büro:acme/web.git",
          afterChanges(5, "gitlab.example.com", "+"),
          // Only Windows has drives.
          "w:/acme/web.git",
        )),
        ...(yield* Effect.forEach(
          [
            "ssh",
            "ssh -i ~/.ssh/id_work",
            "ssh -i ~/.ssh/id_work -o IdentitiesOnly=yes",
            "ssh -4 -q -T -v -C",
            "ssh -6",
          ],
          (command, index) =>
            withSshCommand(
              `plain ssh ${index}`,
              command,
              "git@gitlab.example.com-work:acme/web.git",
            ),
        )),
        yield* withSshCommand(
          "other command https",
          "ssh -F other-config",
          "https://gitlab.example.com/acme/web.git",
        ),
      ],
      "behind an alias typed with other capitals than its Host": yield* clonesOf(
        "other capitals",
        "git@work:acme/web.git",
        "git@WORK:acme/web.git",
      ),
      "with a one-part path": yield* clonesOf(
        "one part",
        "https://gitlab.example.com/web.git",
        "https://gitlab.example.com/web",
        "https://me:origin-secret@gitlab.example.com:8443/web.git/",
        "git://gitlab.example.com/web.git",
        "git@gitlab.example.com:web.git",
        "gitlab.example.com:web.git",
        "git@gitlab.example.com:/web.git",
        "ssh://git@gitlab.example.com/web.git",
        "git+ssh://git@gitlab.example.com:2222/web.git",
        "git@gitlab.example.com-work:web.git",
        "ssh://git@gitlab.example.com-work/web.git",
        "git@_work:Web.git",
      ),
      "with a one-part path on another host": yield* clonesOf(
        "one part elsewhere",
        "https://git.example.com/web.git",
        "git@github.com-mirror:web.git",
      ),
      "with a deeper path": yield* clonesOf(
        "deeper",
        "https://gitlab.example.com/a/b/c/web.git",
        "ssh://git@gitlab.example.com:2222/a/b/c/web.git",
        "git@gitlab.example.com:a/b/c/web.git",
        "git@gitlab.example.com:/a/b/c/web",
        "git@gitlab.example.com-work:a/b/c/web.git",
      ),
      "with a space in its name": yield* clonesOf(
        "space",
        "https://gitlab.example.com/acme/we%20b.git",
        "ssh://git@gitlab.example.com/acme/we%20b.git",
        "git@gitlab.example.com:acme/we b.git",
        "git@gitlab.example.com-work:acme/we b.git",
      ),
      "with a space in its one-part name": yield* clonesOf(
        "one part space",
        "https://gitlab.example.com/we%20b.git",
        "git@gitlab.example.com:we b.git",
        "git@gitlab.example.com-work:we b.git",
      ),
      "another on the private forge": yield* clonesOf(
        "private docs",
        "https://gitlab.example.com/acme/docs.git",
        "git@_work:acme/docs.git",
      ),
      "at an IPv6 address": yield* clonesOf(
        "ip6",
        "https://[2001:db8::7]/acme/web.git",
        "ssh://git@[2001:db8::7]:2222/acme/web.git",
        "git@[2001:db8::7]:acme/web.git",
        "git@ip6-box:acme/web.git",
        afterChanges(5, "2001:db8::7"),
      ),
      "on Azure DevOps": yield* clonesOf(
        "azure",
        "https://dev.azure.com/org/proj/_git/repo",
        "https://org@dev.azure.com/org/proj/_git/repo",
        "git@ssh.dev.azure.com:v3/org/proj/repo",
        "ssh://git@ssh.dev.azure.com/v3/org/proj/repo",
        "https://org.visualstudio.com/proj/_git/repo",
        "https://org.visualstudio.com/DefaultCollection/proj/_git/repo",
        "org@vs-ssh.visualstudio.com:v3/org/proj/repo",
        "git@azure-work:v3/org/proj/repo",
      ),
      "another on Azure DevOps": yield* clonesOf(
        "azure other",
        "https://dev.azure.com/org/proj/_git/other",
        "git@azure-work:v3/org/proj/other",
      ),
      "behind five aliases in a circle": yield* clonesOf("circle", ...loopOf(5)),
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
      "where ssh is not installed": yield* clonesOf(
        "not installed",
        `https://${sshWithoutAnswer.notInstalled}/acme/web.git`,
        `http://${sshWithoutAnswer.notInstalled}/acme/web.git`,
        `git://${sshWithoutAnswer.notInstalled}/acme/web.git`,
      ),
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
    expect(found.get("unknown")).toBeUndefined();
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
      ...(yield* clonesOf(
        "six changes",
        afterChanges(6, "github.com"),
        afterChanges(6, "gitlab.example.com"),
        afterChanges(6, "2001:db8::7"),
        afterChanges(6, "gitlab.example.com", "+"),
        ...loopOf(6),
      )).map((folder) => [folder, "unknown"] as const),
      ...(yield* clonesOf(
        "no usable HostName",
        `https://${sshWithoutAnswer.silent}/acme/web.git`,
        `git@${sshWithoutAnswer.silent}:acme/web.git`,
        "git@to-silent:acme/web.git",
        "https://dash.example.com/acme/web.git",
        "git@dash.example.com:acme/web.git",
        "git@to-dash:acme/web.git",
        "git@two-words:acme/web.git",
      )).map((folder) => [folder, "unknown"] as const),
      ...(yield* clonesOf(
        "ssh can't be asked",
        `git@${sshWithoutAnswer.notInstalled}:acme/web.git`,
        `ssh://git@${sshWithoutAnswer.notInstalled}/acme/web.git`,
        "git@-oops.example.org:acme/web.git",
        "https://-oops.example.org/acme/web.git",
        "git@two words:acme/web.git",
        "git@bell\u0007:acme/web.git",
        "ssh://git@gitlab%2Eexample.com/acme/web.git",
      )).map((folder) => [folder, "unknown"] as const),
      ...(yield* clonesOf(
        "not an address",
        "ext::https://gitlab.example.com/acme/web.git",
        "other::https://github.com/acme/web.git",
        "codecommit://gitlab.example.com/acme/web.git",
        "https:///acme/web.git",
        "ssh://git@/acme/web.git",
        "git@:acme/web.git",
        "https://gitlab.example.com",
        "https://gitlab.example.com/",
        "ssh://git@gitlab.example.com/",
        "git@gitlab.example.com:",
        "git@gitlab.example.com:.git",
        "https://github.com/",
      )).map((folder) => [folder, "unknown"] as const),
      ...(yield* Effect.forEach(
        [
          "ssh -F other-config",
          "ssh -Fother-config",
          "ssh -4F other-config",
          "ssh -i ~/.ssh/id_work -F other-config",
          "ssh -o HostName=git.example.com",
          "ssh -oHostName=git.example.com",
          "ssh -o IdentitiesOnly=yes -o HostName=git.example.com",
          "ssh git.example.com",
          "ssh -i ~/.ssh/id_work; other-ssh",
          "other-ssh",
          "other-ssh -i ~/.ssh/id_work",
        ],
        (command, index) =>
          withSshCommand(`other ssh ${index}`, command, "git@gitlab.example.com:acme/web.git"),
      )).map((folder) => [folder, "unknown"] as const),
      [
        yield* withSshCommand(
          "other command alias",
          "ssh -F other-config",
          "git@github.com-work:acme/web.git",
        ),
        "unknown",
      ],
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
      layerOrigin.pipe(
        Layer.provideMerge(layerSshConfig),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
      ),
    ),
  ),
);

it.effect.each([
  [{ GIT_SSH_COMMAND: "ssh -F other-config" }, "unknown"],
  [{ GIT_SSH_COMMAND: "other-ssh" }, "unknown"],
  [{ GIT_SSH: "/opt/other-ssh" }, "unknown"],
  [{ GIT_SSH_COMMAND: "ssh -i ~/.ssh/id_work" }, "gitlab.example.com/acme/web"],
] as const)("with %j, an SSH address of a private forge has the key %s", ([ssh, key]) =>
  Effect.gen(function* () {
    const folderOf = (origin: string) =>
      Effect.map(makeFolder(gitConfig.remotes({ origin })), ({ folder }) => folder);
    expect([
      yield* keyOf(yield* folderOf("git@gitlab.example.com:acme/web.git")),
      yield* keyOf(yield* folderOf("https://gitlab.example.com/acme/web.git")),
      yield* keyOf(yield* folderOf("git@github.com:acme/web.git")),
    ]).toEqual([key, "gitlab.example.com/acme/web", "github.com/acme/web"]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerOrigin.pipe(
        Layer.provideMerge(layerSshConfig),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Layer.succeed(HostProcess.Environment, { ...process.env, ...ssh })),
      ),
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
