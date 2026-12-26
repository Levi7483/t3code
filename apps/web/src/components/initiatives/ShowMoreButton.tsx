import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { Button } from "../ui/button";

/** Adds up to `page` of the `hidden` rows to a list, and says how many. */
export function ShowMoreButton({
  hidden,
  page,
  onShow,
}: {
  readonly hidden: number;
  readonly page: number;
  readonly onShow: () => void;
}) {
  const gt = useGT();
  const count = Math.min(hidden, page);
  if (count <= 0) return null;
  return (
    <Button size="xs" variant="ghost-muted" onClick={onShow}>
      <ChevronDownIcon />
      {gt`${plural(
        { count },
        { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` },
      )}`}
    </Button>
  );
}
