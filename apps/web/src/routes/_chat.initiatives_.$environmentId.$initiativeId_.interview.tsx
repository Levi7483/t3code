import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { InterviewPage } from "../components/initiatives/interview/InterviewPage";
import { explanationSearchFromUrl } from "../components/initiatives/useExplanationInAddress";

// Not `threadId`: shortcuts, the sidebar and the palette act on the thread they find by that name.
export const Route = createFileRoute("/_chat/initiatives_/$environmentId/$initiativeId_/interview")(
  {
    validateSearch: explanationSearchFromUrl,
    component: function InterviewRoute() {
      const { environmentId, initiativeId } = Route.useParams();
      return (
        <InterviewPage
          key={`${environmentId}:${initiativeId}`}
          threadRef={scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(initiativeId))}
          search={Route.useSearch()}
        />
      );
    },
  },
);
