import { createFileRoute } from "@tanstack/react-router";

import { InitiativesPage } from "../components/initiatives/InitiativesPage";

export const Route = createFileRoute("/_chat/initiatives")({
  component: InitiativesPage,
});
