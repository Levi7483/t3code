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
  ["github-work", "github.com"],
  ["github-443", "ssh.github.com"],
  ["github-mirror", "git.example.com"],
  ["gitlab-work", "gitlab.com"],
  ["azure-work", "ssh.dev.azure.com"],
  ["gitlab.example.com-work", "gitlab.example.com"],
  ["testalias", "Work"],
  ["Work", "gitlab.example.com"],
  ["w", "gitlab.example.com"],
  ["code-work", "code.example.com"],
  ["code.example.com", "ssh.code.internal"],
  ["build-box", "192.0.2.7"],
  ["build.example.com", "192.0.2.7"],
  ["a.example.com", "b.example.com"],
  ["b.example.com", "a.example.com"],
  ["to-exits", "exits.example.com"],
  ["to-dash", "-bad.dev.azure.com"],
  ["to-two-words", "two words.dev.azure.com"],
  ["to-port", "example.com:2222"],
]);
/** An address that ssh leads from host to host, this many times, until it gets to `last`. */
const afterChanges = (changes: number, last: string) => {
  const step = (number: number) => `step${number}.of${changes}.to.${last}`;
  for (let number = 1; number <= changes; number += 1) {
    sshHostNames.set(step(number), number === changes ? last : step(number + 1));
  }
  return `git@${step(1)}:acme/web.git`;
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
  /^(?:(?:www\.|ssh\.)?github\.com|(?:www\.|altssh\.)?(?:gitlab\.com|bitbucket\.org)|(?:.+\.)?dev\.azure\.com|.+\.visualstudio\.com)\.?$/i;

/**
 * Answers `ssh -G` from `sshHostNames`, never from this computer's SSH config. Being asked about a
 * public host, or given a password or something that ssh would read as an option, fails the test.
 * Git runs without this computer's own configuration.
 */
const layerSshConfig = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) return spawner.spawn(command);
      if (command.command !== "ssh") {
        const env = {
          ...command.options.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        };
        return spawner.spawn(
          ChildProcess.make(command.command, command.args, { ...command.options, env }),
        );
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

/** Only Windows has drives, and this computer's own SSH command must not count. */
const layerTest = (environment: Record<string, string> = {}) =>
  layerOrigin.pipe(
    Layer.provideMerge(layerSshConfig),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, {
        ...process.env,
        GIT_SSH: undefined,
        GIT_SSH_COMMAND: undefined,
        ...environment,
      }),
    ),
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
        yield* cloneOf("ssh", "git@github.com:acme/web.git"),
        yield* cloneOf("www", "https://www.github.com/acme/web.git"),
        yield* cloneOf("alias over 443", "git@github-443:acme/web.git"),
        yield* cloneOf("five changes", afterChanges(5, "github.com")),
        yield* insideOf(https),
        yield* worktreeOf("https"),
        at("worktrees", "deeper", "https", "src"),
      ],
      "behind an alias of another host": yield* clonesOf(
        "mirror",
        "git@github-mirror:acme/web.git",
        "https://git.example.com/acme/web.git",
      ),
      "on a private forge": yield* clonesOf(
        "private",
        "https://gitlab.example.com/acme/web.git",
        "http://me:origin-secret@gitlab.example.com:8080/acme/web",
        "git://gitlab.example.com/acme/web.git",
        "ssh://gitlab.example.com/acme/web.git",
        "gitlab.example.com:acme/web.git",
        "git@gitlab.example.com:/acme/web.git",
        "https://gitlab.example.com//acme//web.git/",
        "git@GitLab.Example.com:Acme/Web.git",
        "git@gitlab.example.com-work:acme/web.git",
        "git@Work:acme/web.git",
        "ssh://git@testalias/acme/web.git",
        "w:/acme/web.git",
        afterChanges(5, "gitlab.example.com"),
      ),
      "behind an alias typed with other capitals than its Host": yield* clonesOf(
        "other capitals",
        "git@work:acme/web.git",
      ),
      "with a one-part path": yield* clonesOf(
        "one part",
        "https://gitlab.example.com/web.git",
        "git@Work:web.git",
      ),
      "with a space in its name": yield* clonesOf(
        "space",
        "https://gitlab.example.com/acme/we%20b.git",
        "git@gitlab.example.com:acme/we b.git",
      ),
      "with a name in another language": yield* clonesOf(
        "language",
        "https://gitlab.example.com/acme/%C3%BCber.git",
        "git@gitlab.example.com:acme/über.git",
      ),
      "another on the private forge": yield* clonesOf(
        "private docs",
        "https://gitlab.example.com/acme/docs.git",
        "git@Work:acme/docs.git",
      ),
      "on Azure DevOps": yield* clonesOf(
        "azure",
        "https://dev.azure.com/org/proj/_git/repo",
        "https://org.visualstudio.com/proj/_git/repo",
        "https://org.visualstudio.com/DefaultCollection/proj/_git/repo",
        "org@vs-ssh.visualstudio.com:v3/org/proj/repo",
        "git@azure-work:v3/org/proj/repo",
      ),
      "on a private forge with another name for ssh": yield* clonesOf(
        "renamed",
        "https://code.example.com/acme/web.git",
        "ssh://git@code.example.com/acme/web.git",
        "git@code-work:acme/web.git",
      ),
      "on a private forge that ssh reaches by its address": yield* clonesOf(
        "address",
        "https://build.example.com/acme/web.git",
        "git@build-box:acme/web.git",
        "https://192.0.2.7/acme/web.git",
      ),
      "where ssh is not installed": yield* clonesOf(
        "not installed",
        `https://${sshWithoutAnswer.notInstalled}/acme/web.git`,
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
      [yield* repository("broken", gitConfig.broken), "unknown"],
      [yield* repository("broken remotes", gitConfig.brokenRemotes), "unknown"],
      [yield* cloneOf("empty", ""), "unknown"],
      [
        yield* repository(
          "without address",
          `${gitConfig.noRemote}[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
        ),
        "unknown",
      ],
      [
        yield* repository(
          "through a helper",
          `${gitConfig.origin}[remote "origin"]\n\tvcs = other\n`,
        ),
        "unknown",
      ],
      ...(yield* clonesOf(
        "refused",
        "file://[oops/source",
        "file:///oops%zz",
        // Forms of an address.
        "ext::https://gitlab.example.com/acme/web.git",
        "codecommit://gitlab.example.com/acme/web.git",
        "git+ssh://git@gitlab.example.com/acme/web.git",
        "https://[2001:db8::7]/acme/web.git",
        "[git@gitlab.example.com:2222]:acme/web.git",
        "https://gitlab.example.com/acme/web.git?ref=main",
        // Quoted, or Git would take the rest for a comment.
        '"git@gitlab.example.com:acme/web.git#main"',
        // Hosts.
        "https:///acme/web.git",
        "ssh://git@/acme/web.git",
        "https://github.com./acme/web.git",
        "https://-bad.dev.azure.com/org/proj/_git/repo",
        "git@two words:acme/web.git",
        "git@_work:acme/web.git",
        "git@company+work:acme/web.git",
        "ssh://git@github%2Ecom/acme/web.git",
        // Paths.
        "https://github.com/",
        "git@github.com:.git",
        "https://github.com/org/..",
        "https://github.com/org/../acme/web.git",
        "https://github.com/%2e",
        "https://github.com/org/%2e%2e",
        "https://github.com/acme%2Fweb.git",
        "https://github.com/acme%5Cweb.git",
        "https://github.com/acme/web%0A.git",
        "https://github.com/acme/100%.git",
        "https://github.com/acme/%FF.git",
        // What ssh answers.
        `https://${sshWithoutAnswer.exits}/acme/web.git`,
        `git@${sshWithoutAnswer.exits}:acme/web.git`,
        "git@to-exits:acme/web.git",
        `git@${sshWithoutAnswer.hangs}:acme/web.git`,
        `git@${sshWithoutAnswer.notAllowed}:acme/web.git`,
        `git@${sshWithoutAnswer.notInstalled}:acme/web.git`,
        `git@${sshWithoutAnswer.silent}:acme/web.git`,
        `https://${sshWithoutAnswer.silent}/acme/web.git`,
        "git@to-dash:v3/org/proj/repo",
        "git@to-two-words:v3/org/proj/repo",
        "git@to-port:acme/web.git",
        "git@a.example.com:acme/web.git",
        afterChanges(6, "github.com"),
      )).map((folder) => [folder, "unknown"] as const),
    ];
    for (const [folder, key] of answers) {
      const origin = yield* fs
        .readFileString(path.join(folder, ".git", "config"))
        .pipe(Effect.orElseSucceed(() => ""));
      expect([folder, origin, yield* keyOf(folder)]).toEqual([folder, origin, key]);
    }

    // Nothing is remembered from the first time.
    yield* fs.writeFileString(path.join(https, ".git", "config"), gitConfig.originOf("acme/docs"));
    expect(yield* keyOf(https)).toBe(yield* keyOf(at("docs")));
    yield* fs.writeFileString(path.join(https, ".git", "config"), gitConfig.noRemote);
    expect(yield* keyOf(https)).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(layerTest())),
);

/** Every line is one repository, by its key, and the ordinary ways to clone it. */
const ORDINARY_CLONES = {
  "github.com/acme/web": [
    "https://github.com/acme/web",
    "https://github.com/acme/web.git",
    "https://me@github.com/acme/web.git",
    "git@github.com:acme/web.git",
    "ssh://git@github.com/acme/web.git",
    "ssh://git@ssh.github.com:443/acme/web.git",
    "git@github-work:acme/web.git",
  ],
  "gitlab.com/acme/web": [
    "https://gitlab.com/acme/web",
    "https://gitlab.com/acme/web.git",
    "https://me@gitlab.com/acme/web.git",
    "git@gitlab.com:acme/web.git",
    "ssh://git@gitlab.com/acme/web.git",
    "ssh://git@altssh.gitlab.com:443/acme/web.git",
    "git@gitlab-work:acme/web.git",
  ],
  "gitlab.com/acme/tools/cli/web": [
    "https://gitlab.com/acme/tools/cli/web.git",
    "git@gitlab.com:acme/tools/cli/web.git",
    "ssh://git@altssh.gitlab.com:443/acme/tools/cli/web.git",
  ],
  "bitbucket.org/acme/web": [
    "https://me@bitbucket.org/acme/web.git",
    "git@bitbucket.org:acme/web.git",
    "ssh://git@altssh.bitbucket.org:443/acme/web.git",
  ],
  "dev.azure.com/acme/my%20project/_git/web": [
    "https://acme@dev.azure.com/acme/My%20Project/_git/web",
    "git@ssh.dev.azure.com:v3/acme/My%20Project/web",
  ],
  "gitlab.example.com/acme/web": [
    "https://gitlab.example.com/acme/web.git",
    "https://gitlab.example.com:8443/acme/web.git",
    "ssh://git@gitlab.example.com:2222/acme/web.git",
    "git@gitlab.example.com:acme/web.git",
    "git@Work:acme/web.git",
  ],
  // Bitbucket Data Center has `/scm/`, and the path it is served at, only in its HTTP addresses.
  "code.example.org/acme/web": [
    "https://code.example.org/scm/ACME/web.git",
    "https://code.example.org/bitbucket/scm/acme/web.git",
    "ssh://git@code.example.org:7999/acme/web.git",
  ],
  "bitbucket.example.org/~me/web": [
    "https://bitbucket.example.org/scm/~me/web.git",
    "ssh://git@bitbucket.example.org:7999/~me/web.git",
  ],
  "gitlab.com/scm/acme/web": [
    "https://gitlab.com/scm/acme/web.git",
    "git@gitlab.com:scm/acme/web.git",
  ],
};

type SshSetting = "core.sshCommand" | "GIT_SSH_COMMAND" | "GIT_SSH";
/** The key of a clone of each origin, with this SSH command set in its Git config or for T3 Code. */
const keysWith = (
  setting: SshSetting,
  command: string | undefined,
  origins: ReadonlyArray<string>,
) =>
  Effect.forEach(
    origins,
    Effect.fnUntraced(function* (origin) {
      const { folder } = yield* makeFolder(
        gitConfig.remotes({ origin }) +
          (setting === "core.sshCommand" && command !== undefined
            ? `[core]\n\tsshCommand = ${JSON.stringify(command)}\n`
            : ""),
      );
      return [origin, yield* keyOf(folder)] as const;
    }),
    { concurrency: 8 },
  ).pipe(
    Effect.scoped,
    Effect.provide(
      layerTest(
        setting === "core.sshCommand" || command === undefined ? {} : { [setting]: command },
      ),
    ),
  );

it.effect.each<readonly [SshSetting, string | undefined]>([
  ["core.sshCommand", undefined],
  ["core.sshCommand", "ssh -i ~/.ssh/work -o IdentitiesOnly=yes"],
  ["core.sshCommand", 'ssh -i "C:/Users/First Last/.ssh/work"'],
  ["core.sshCommand", 'ssh -i "C:\\Users\\First Last\\.ssh\\work" -oIdentitiesOnly=yes'],
  ["core.sshCommand", "ssh -i '/Users/Joël Garcia/.ssh/work' -o \"IdentitiesOnly=yes\""],
  ["core.sshCommand", "ssh -i /Users/joël/.ssh/work"],
  ["core.sshCommand", "/usr/bin/ssh"],
  ["core.sshCommand", "C:/Windows/System32/OpenSSH/ssh.exe"],
  ["core.sshCommand", "c:\\windows\\system32\\openssh\\SSH.EXE"],
  ["GIT_SSH_COMMAND", "/opt/homebrew/bin/ssh -4 -q -T -v -C"],
  ["GIT_SSH", "/usr/local/bin/ssh"],
])("with %s %s, every ordinary clone of a repository has its key", ([setting, command]) =>
  Effect.gen(function* () {
    const expected = Object.entries(ORDINARY_CLONES).flatMap(([key, origins]) =>
      origins.map((origin) => [origin, key]),
    );
    const origins = Object.values(ORDINARY_CLONES).flat();
    expect(yield* keysWith(setting, command, origins)).toEqual(expected);
  }),
);

it.effect.each<readonly [SshSetting, string]>([
  ["core.sshCommand", "ssh -F other-config"],
  ["core.sshCommand", "ssh -4F other-config"],
  ["core.sshCommand", "ssh -o HostName=git.example.com"],
  ["core.sshCommand", "ssh git.example.com"],
  ["core.sshCommand", "ssh -i ~/.ssh/work; other-ssh"],
  ["core.sshCommand", 'ssh -i "$(other-ssh)"'],
  ["core.sshCommand", 'ssh -i "C:\\work\\" -oHostName=git.example.com "'],
  ["core.sshCommand", "ssh -oHostName=git.example.com"],
  ["core.sshCommand", "other-ssh"],
  ["core.sshCommand", "./tools/ssh"],
  ["core.sshCommand", "~/bin/ssh"],
  ["core.sshCommand", "/opt/work/bin/ssh"],
  ["GIT_SSH_COMMAND", "ssh -F other-config"],
  ["GIT_SSH", "/opt/work/bin/ssh"],
])("with %s %s, only addresses that don't go over SSH have a key", ([setting, command]) =>
  Effect.gen(function* () {
    const expected = [
      ["git@github.com:acme/web.git", "unknown"],
      ["ssh://git@gitlab.example.com/acme/web.git", "unknown"],
      ["https://github.com/acme/web.git", "github.com/acme/web"],
      ["https://gitlab.example.com/acme/web.git", "gitlab.example.com/acme/web"],
    ] as const;
    const origins = expected.map(([origin]) => origin);
    expect(yield* keysWith(setting, command, origins)).toEqual(expected);
  }),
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
