import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { InitiativeBoardPage } from "../components/initiatives/InitiativeBoardPage";
import { boardSearchFromUrl } from "../components/initiatives/useBoardTasks";

// Not `threadId`: shortcuts, the sidebar and the palette act on the thread they find by that name.
export const Route = createFileRoute("/_chat/initiatives_/$environmentId/$initiativeId")({
  validateSearch: boardSearchFromUrl,
  component: function InitiativeBoardRoute() {
    const { environmentId, initiativeId } = Route.useParams();
    return (
      <InitiativeBoardPage
        key={`${environmentId}:${initiativeId}`}
        threadRef={scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(initiativeId))}
        search={Route.useSearch()}
      />
    );
  },
});
