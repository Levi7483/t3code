import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { onTestFinished } from "vite-plus/test";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { ENVIRONMENT_ID } from "./fakeEnvironment";
import { render } from "./render";

type AppRouter = ReturnType<typeof getRouter>;

// Loading the pages' modules can take most of a test's 15 s limit on a busy machine. Loaded here,
// that time doesn't count against whichever test runs first.
const { loadRouteChunk, routesById } = getRouter(createMemoryHistory());
await Promise.all(
  (
    [
      "/_chat",
      "/_chat/",
      "/_chat/initiatives",
      "/_chat/initiatives_/$environmentId/$initiativeId",
      "/_chat/initiatives_/$environmentId/$initiativeId_/interview",
    ] as const
  ).map((id) => loadRouteChunk(routesById[id])),
);

/**
 * Boots the whole app at `path`, with onboarding done. Install the fake environment first.
 * `beforeRender` gets the loaded router, for a test that watches where the first render goes.
 */
export async function openApp(path: string, beforeRender?: (router: AppRouter) => void) {
  let isOver = false;
  let opening: ReturnType<typeof boot> | undefined;
  // A test that runs out of time goes on in the background. If its app rendered beside the next
  // test's, their act() calls would interleave, after which React draws nothing more in this file.
  onTestFinished(async () => {
    isOver = true;
    const app = await opening?.catch(() => null);
    await app?.[Symbol.asyncDispose]();
  });
  opening = boot(path, (router) => {
    if (isOver) throw new Error("The test ran out of time before its app had loaded.");
    beforeRender?.(router);
  });
  return opening;
}

async function boot(path: string, beforeRender: (router: AppRouter) => void) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  // A closed page's cached query can keep the last test's initiatives open.
  appAtomRegistry.refresh(
    serverEnvironment.initiativesLive({ environmentId: ENVIRONMENT_ID, input: {} }),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  beforeRender(router);
  // AppRoot brings its own router.
  return { ...(await render(<AppRoot router={router} />, { router: false })), router };
}
