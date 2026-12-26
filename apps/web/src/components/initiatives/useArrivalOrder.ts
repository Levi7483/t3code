import { useState } from "react";

/**
 * `items` in the order they first appeared here, new ones last. A new request then never moves
 * the one being answered, even when it changes what the list is sorted by. Until `isFixed`, the
 * order is that of `items`. An item that is `away` for a moment keeps its place.
 */
export function useArrivalOrder<Item>(
  items: ReadonlyArray<Item>,
  idOf: (item: Item) => string,
  isFixed = true,
  away: ReadonlyArray<string> = [],
): ReadonlyArray<Item> {
  const byId = new Map(items.map((item) => [idOf(item), item]));
  const [order, setOrder] = useState<ReadonlyArray<string>>(() => [...byId.keys()]);
  const next = [...new Set([...(isFixed ? order : []), ...byId.keys()])].filter(
    (id) => byId.has(id) || away.includes(id),
  );
  if (next.length !== order.length || next.some((id, index) => id !== order[index])) {
    setOrder(next);
  }
  return next.flatMap((id) => byId.get(id) ?? []);
}
