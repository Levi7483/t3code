import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  actOnSuggestion,
  changeSuggestion,
  dropSuggestionEdit,
  readSuggestionEdit,
  retrySave,
  saveSuggestion,
  viewSuggestion,
  type LinearSuggestionDraft,
  type SuggestionFailure,
} from "./linearSuggestionEdits";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const version = (
  revision: number,
  body: string,
  status: LinearSuggestionDraft["status"] = "open",
  health: LinearSuggestionDraft["health"] = null,
): LinearSuggestionDraft => ({
  id: "suggestion",
  kind: "project",
  key: null,
  title: "Website relaunch",
  url: "https://linear.app/acme/project/website",
  stateName: null,
  health,
  preview: body,
  body,
  status,
  mayBePosted: false,
  edited: false,
  revision,
  projectName: "Website relaunch",
  linked: true,
  problem: null,
  retryAt: null,
  postUrl: null,
  suggestedAt: "2026-03-17T19:12:28.000Z",
  closedAt: status === "posted" || status === "dismissed" ? "2026-03-17T20:00:00.000Z" : null,
});

type Answer = { readonly value: { readonly revision: number } } | { failure: SuggestionFailure };
const savedAs = (revision: number): Answer => ({ value: { revision } });
const LOST: Answer = { failure: { reason: null, message: "The connection was lost." } };
const REFUSED: Answer = { failure: { reason: "linear", message: "Nothing was sent." } };
const NONE = new Promise<Answer>(() => {});

let windows = 0;

/** One window's row, opened at `opened`. */
function openRow(opened: LinearSuggestionDraft) {
  const key = `row ${++windows}`;
  const asked: Array<{ readonly revision: number; readonly body: string }> = [];
  const row = {
    asked,
    opened,
    live: opened as LinearSuggestionDraft | null | undefined,
    /** What the server answers; it doesn't until this is set. */
    answer: NONE as Answer | Promise<Answer>,
    edit: () => readSuggestionEdit(key),
    view: () => viewSuggestion(readSuggestionEdit(key), suggestion()),
    type: (body: string) => changeSuggestion(key, suggestion(), { body }, send),
    pick: (health: LinearSuggestionDraft["health"]) =>
      changeSuggestion(key, suggestion(), { health }, send),
    /** Long enough for the text to save itself. */
    pause: () => vi.advanceTimersByTimeAsync(1_000),
    save: () => settled(saveSuggestion(key, send)),
    retry: () => settled(retrySave(key, suggestion(), send)),
    act: (action: "post" | "dismiss") => settled(actOnSuggestion(key, suggestion(), action, send)),
    showCurrent: () => {
      dropSuggestionEdit(key);
      if (row.live) row.opened = row.live;
    },
  };
  const suggestion = () => ({ opened: row.opened, saved: row.live });
  const send = async ({ revision, body }: { readonly revision: number; readonly body: string }) => {
    asked.push({ revision, body });
    return row.answer;
  };
  const settled = async (request: Promise<unknown>) => {
    void request;
    await vi.advanceTimersByTimeAsync(0);
  };
  return row;
}
type Row = ReturnType<typeof openRow>;

/**
 * What the row says. "due": the server doesn't have the text, which is about to be saved or is
 * being sent. "left": nothing will save it. "kept": changed, and the user's own text is still here.
 */
const says = (row: Row) => {
  const { isChanged, isUnsaved, isLeftUnsaved, isKept } = row.view();
  if (isChanged) {
    expect({ isUnsaved, isLeftUnsaved }).toEqual({ isUnsaved: isKept, isLeftUnsaved: false });
    return isKept ? "kept" : "changed";
  }
  if (isLeftUnsaved) expect(isUnsaved).toBe(true);
  return isLeftUnsaved ? "left" : isUnsaved ? "due" : "ok";
};

/** What the subscription may say. The user types B, and C after it; X is someone else's. */
const LIVE = {
  "-": undefined,
  A0: version(0, "A"),
  A1: version(1, "A"),
  B2: version(2, "B"),
  C2: version(2, "C"),
  X2: version(2, "X"),
  "A2~": version(2, "A", "posting"),
  "B2~": version(2, "B", "posting"),
  A3: version(3, "A"),
  B3: version(3, "B"),
  "A3?": version(3, "A", "unsure"),
  "B3?": version(3, "B", "unsure"),
  B4: version(4, "B"),
  gone: null,
  "A3+": version(3, "A", "posted"),
  B3x: version(3, "B", "dismissed"),
} as const;

const typed = async (row: Row) => row.type("B");
const lostSave = async (row: Row) => {
  row.type("B");
  row.answer = LOST;
  await row.save();
};

// "." can't happen: the window already has that revision with something else.
const TABLE = `
                                  | -    A0   A1   B2      C2      X2      A2~     B2~     A3      B3      A3?     B3?     B4      gone    A3+     B3x
untouched                         | ok   ok   ok   changed changed changed changed changed changed changed changed changed changed changed changed changed
typed                             | due  due  due  changed kept    kept    kept    changed kept    changed kept    changed changed kept    kept    changed
saving                            | due  due  due  ok      due     due     due     ok      due     ok      due     ok      ok      due     due     ok
saved                             | ok   ok   ok   ok      .       .       .       .       kept    changed kept    changed changed kept    kept    changed
save failed                       | left left left ok      kept    kept    kept    changed kept    changed kept    changed changed kept    kept    changed
save answer lost                  | left left left ok      kept    kept    kept    changed kept    changed kept    changed changed kept    kept    changed
two save answers lost             | left left left left    ok      kept    kept    kept    kept    kept    kept    kept    kept    kept    kept    kept
posting                           | due  due  due  ok      due     due     due     ok      due     ok      due     ok      ok      due     due     ok
post failed                       | left left left ok      kept    kept    kept    ok      kept    ok      kept    ok      changed kept    kept    changed
post answer lost                  | left left left ok      kept    kept    kept    ok      kept    ok      kept    ok      changed kept    kept    changed
untouched, post answer lost       | ok   ok   ok   changed changed changed ok      changed ok      changed ok      changed changed changed changed changed
typed after a lost post answer    | due  due  due  changed kept    kept    kept    changed due     changed kept    changed changed kept    kept    changed
opened while posting              | ok   ok   ok   .       .       .       ok      .       ok      changed ok      changed changed changed changed changed
`;

const SITUATIONS: Record<
  string,
  {
    readonly opened?: LinearSuggestionDraft;
    readonly shows: string;
    /** The version this window last confirmed. */
    readonly base?: number;
    readonly busy?: boolean;
    readonly before: (row: Row) => Promise<void>;
  }
> = {
  untouched: { shows: "A", before: async () => {} },
  typed: { shows: "B", before: typed },
  saving: {
    shows: "B",
    busy: true,
    before: async (row) => {
      row.type("B");
      await row.pause();
    },
  },
  saved: {
    shows: "B",
    base: 2,
    before: async (row) => {
      row.type("B");
      row.answer = savedAs(2);
      await row.pause();
    },
  },
  "save failed": {
    shows: "B",
    before: async (row) => {
      row.type("B");
      row.answer = REFUSED;
      await row.save();
    },
  },
  "save answer lost": { shows: "B", before: lostSave },
  "two save answers lost": {
    shows: "C",
    before: async (row) => {
      await lostSave(row);
      row.type("C");
      await row.save();
    },
  },
  posting: {
    shows: "B",
    busy: true,
    before: async (row) => {
      row.type("B");
      await row.act("post");
    },
  },
  "post failed": {
    shows: "B",
    before: async (row) => {
      row.type("B");
      row.answer = REFUSED;
      await row.act("post");
    },
  },
  "post answer lost": {
    shows: "B",
    before: async (row) => {
      row.type("B");
      row.answer = LOST;
      await row.act("post");
    },
  },
  "untouched, post answer lost": {
    shows: "A",
    before: async (row) => {
      row.answer = LOST;
      await row.act("post");
    },
  },
  "typed after a lost post answer": {
    shows: "B",
    before: async (row) => {
      row.answer = LOST;
      await row.act("post");
      row.type("B");
    },
  },
  "opened while posting": {
    opened: version(2, "A", "posting"),
    base: 2,
    shows: "A",
    before: async () => {},
  },
};

const [[, columns], ...ROWS] = TABLE.trim()
  .split("\n")
  .map((line) => line.split("|").map((part) => part.trim())) as [string[], ...string[][]];

it.each(ROWS)("what a suggestion's row says and sends: %s", async (name, cells) => {
  const { opened = version(1, "A"), shows, base = 1, busy = false, before } = SITUATIONS[name!]!;
  const names = columns!.split(/ +/) as Array<keyof typeof LIVE>;
  const expected = cells!.split(/ +/);
  expect(expected).toHaveLength(names.length);
  const start = async (live: Row["live"], reopened: boolean) => {
    const row = openRow(opened);
    await before(row);
    row.live = live;
    if (reopened && live) row.opened = live;
    row.asked.length = 0;
    row.answer = NONE;
    return row;
  };
  for (const [column, liveName] of names.entries()) {
    const word = expected[column]!;
    if (word === ".") continue;
    const live = LIVE[liveName];
    // A row opens with what the subscription says, which has the version opened before by then.
    const canReopen = live !== undefined && (live === null || live.revision >= opened.revision);
    for (const reopened of canReopen ? [false, true] : [false]) {
      // One of which nothing is kept leaves the list.
      if (reopened && word === "changed" && (live === null || live!.closedAt !== null)) continue;
      const seen = reopened && word === "changed" ? "ok" : word;
      const at = `${liveName}${reopened ? ", reopened" : ""}`;
      const row = await start(live, reopened);
      expect(`${at}: ${row.view().body} ${says(row)}`).toBe(
        `${at}: ${seen === word ? shows : live!.body} ${seen}`,
      );
      if (busy || live?.status === "posting") continue;

      // The server refuses what isn't sent from its latest revision.
      const latest = Math.max(base, live?.revision ?? 0);
      const isChanged = seen === "changed" || seen === "kept";
      for (const action of ["post", "dismiss", "type"] as const) {
        // Text that may be in Linear is locked, so nothing can be typed over it either.
        const isBlocked = isChanged || (action === "type" && live?.status === "unsure");
        const next = await start(live, reopened);
        if (action !== "type") await next.act(action);
        else {
          next.type("D");
          // Typing on doesn't take over a version the user hasn't seen.
          if (isBlocked) expect(`${at}: ${says(next)}`).toBe(`${at}: kept`);
          await next.pause();
        }
        const from = next.asked.map(({ revision }) => revision);
        if (isBlocked) expect(from.filter((revision) => revision !== base)).toEqual([]);
        else expect(`${at}, ${action}: ${from.join()}`).toBe(`${at}, ${action}: ${latest}`);
      }
    }
  }
});

it("a suggestion's next request starts from this window's own last version", async () => {
  // Typing goes on while the first part is saved.
  const row = openRow(version(1, "A"));
  row.type("B");
  const { promise, resolve } = Promise.withResolvers<Answer>();
  row.answer = promise;
  await row.pause();
  row.type("C");
  row.answer = LOST;
  resolve(savedAs(2));
  await vi.advanceTimersByTimeAsync(0);
  expect(says(row)).toBe("due");
  await row.pause();
  expect(row.asked).toEqual([
    { revision: 1, body: "B" },
    { revision: 2, body: "C" },
  ]);
  expect(says(row)).toBe("left");

  // That save arrived, though its answer was lost. The next one starts from it.
  row.live = version(3, "C");
  expect(says(row)).toBe("ok");
  row.type("D");
  await row.pause();
  await row.retry();
  expect(row.asked.slice(2)).toEqual([
    { revision: 3, body: "D" },
    { revision: 3, body: "D" },
  ]);
  row.live = version(4, "D");
  expect(says(row)).toBe("ok");
  // What was sent from an earlier version can't be what is there now.
  row.live = version(4, "C");
  expect(says(row)).toBe("kept");
  row.showCurrent();
  expect([row.view().body, says(row)]).toEqual(["C", "ok"]);
  row.answer = NONE;
  await row.act("post");
  expect(row.asked.at(-1)).toEqual({ revision: 4, body: "C" });
});

it("a picked health is the user's own like the text, until it is posted or dismissed", async () => {
  for (const action of ["post", "dismiss"] as const) {
    const row = openRow(version(1, "A"));
    row.pick("atRisk");
    row.answer = LOST;
    await row.save();
    expect([row.view().health, says(row)]).toEqual(["atRisk", "left"]);
    row.live = version(2, "A", "open", "atRisk");
    expect(says(row)).toBe("ok");
    row.live = version(2, "A", "open", "offTrack");
    expect([row.view().health, says(row)]).toEqual(["atRisk", "kept"]);
    row.live = version(2, "A", "open", "atRisk");
    row.answer = savedAs(3);
    await row.act(action);
    expect(row.asked.at(-1)).toEqual({ revision: 2, body: "A" });
    expect(row.edit()).toBeUndefined();
  }
});

it.each([
  ["text", "B", null],
  ["health", "A", "atRisk"],
] as const)("%s typed after a post that may be in Linear isn't lost", async (_, body, health) => {
  for (const status of ["unsure", "posting"] as const) {
    const row = openRow(version(1, "A"));
    row.answer = LOST;
    await row.act("post");
    if (health === null) row.type(body);
    else row.pick(health);
    row.live = version(status === "posting" ? 2 : 3, "A", status);
    row.asked.length = 0;
    // The server keeps the text it was posted with.
    row.answer = savedAs(4);
    await row.act("dismiss");
    const { view, asked } = row;
    expect({ status, asked, says: says(row), ...view() }).toMatchObject({
      status,
      asked: [],
      says: "kept",
      body,
      health,
    });
  }
});
