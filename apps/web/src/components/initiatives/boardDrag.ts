import type {
  ClientRect,
  Collision,
  CollisionDetection,
  DroppableContainer,
  KeyboardCoordinateGetter,
  UniqueIdentifier,
} from "@dnd-kit/core";
import { pointerWithin, useDndContext } from "@dnd-kit/core";
import { hasSortableData } from "@dnd-kit/sortable";
import {
  INITIATIVE_BOARD_COLUMNS,
  type InitiativeBoardColumn,
} from "@t3tools/client-runtime/initiative-board";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";

export const columnDropId = (column: InitiativeBoardColumn) => `column:${column}`;

export const columnOfDropId = (id: string | number) =>
  INITIATIVE_BOARD_COLUMNS.find((column) => columnDropId(column) === id);

/** The columns whose cards have an order of their own. Each is the id of its `SortableContext`. */
export type SortedColumn = Extract<InitiativeBoardColumn, "todo" | "queued" | "blocked">;

export const isSortedColumn = (column: InitiativeBoardColumn): column is SortedColumn =>
  column === "todo" || column === "queued" || column === "blocked";

/** How many of the cards held in Queued are above the pointer. Null unless one would land there. */
export function queueGapOf(collisions: ReadonlyArray<Collision> | null): number | null {
  const gap: unknown = collisions?.[0]?.data?.gap;
  return typeof gap === "number" ? gap : null;
}

export const useQueueGap = () => queueGapOf(useDndContext().collisions);

const sortableOf = (entry: DroppableContainer) =>
  hasSortableData(entry) ? entry.data.current.sortable : null;

/**
 * Where a dragged card would land. The keyboard goes by place in the card's own column, so no
 * height matters.
 */
export function createBoardDrag() {
  let keyboardTarget: UniqueIdentifier | null = null;
  // Not read from the dragged card, which goes when its task is removed.
  let home: SortedColumn = "todo";
  let queued: ReadonlyArray<InitiativeTaskId> = [];

  const moveByOne: KeyboardCoordinateGetter = (event, { context }) => {
    const { active, collisionRect, droppableRects } = context;
    const step = event.code === "ArrowDown" ? 1 : event.code === "ArrowUp" ? -1 : 0;
    if (step === 0 || collisionRect === null || !hasSortableData(active)) return;
    event.preventDefault();
    const { items } = active.data.current.sortable;
    const home = items.indexOf(active.id);
    const at = keyboardTarget === null ? home : items.indexOf(keyboardTarget);
    const place = (at === -1 ? home : at) + step;
    const target = items[place];
    const rect = target === undefined ? undefined : droppableRects.get(target);
    if (target === undefined || rect === undefined) return;
    keyboardTarget = target;
    // Only draws the card there. Below its own place, the cards above it have moved up.
    return {
      x: collisionRect.left,
      y: place > home ? rect.bottom - collisionRect.height : rect.top,
    };
  };

  /**
   * The column under the pointer. In the card's own column, the card under the pointer or nearest
   * to it. From another column to Queued also the gap between two cards.
   */
  const findTarget: CollisionDetection = (args) => {
    const { active, droppableContainers, droppableRects, pointerCoordinates } = args;
    if (pointerCoordinates === null) return [{ id: keyboardTarget ?? active.id }];
    const isColumn = ({ id }: { readonly id: UniqueIdentifier }) =>
      columnOfDropId(id) !== undefined;
    const [column] = pointerWithin({
      ...args,
      droppableContainers: droppableContainers.filter(isColumn),
    });
    if (column === undefined) return [];
    const { y } = pointerCoordinates;
    const cardsOf = (sorted: SortedColumn) =>
      droppableContainers.flatMap((entry): Array<{ id: UniqueIdentifier; rect: ClientRect }> => {
        const rect = droppableRects.get(entry.id);
        return rect === undefined || sortableOf(entry)?.containerId !== sorted
          ? []
          : [{ id: entry.id, rect }];
      });
    if (home !== "queued" && column.id === columnDropId("queued")) {
      const cards = cardsOf("queued").sort((left, right) => left.rect.top - right.rect.top);
      const below = cards.find(({ rect }) => rect.top + rect.height / 2 > y);
      const last = cards.at(-1);
      // One that came during the drag isn't held, and refuses the drop anyway.
      const placeOf = ({ id }: { readonly id: UniqueIdentifier }) =>
        queued.indexOf(id as InitiativeTaskId);
      const gap = below !== undefined ? placeOf(below) : last !== undefined ? placeOf(last) + 1 : 0;
      return [{ id: column.id, data: { gap: gap === -1 ? queued.length : gap } }];
    }
    if (column.id !== columnDropId(home)) return [column];
    return cardsOf(home)
      .map(({ id, rect }) => ({ id, distance: Math.max(rect.top - y, y - rect.bottom, 0) }))
      .sort((left, right) => left.distance - right.distance)
      .slice(0, 1);
  };

  return {
    moveByOne,
    findTarget,
    /** `held` is what Queued shows as the drag starts. */
    start: (from: SortedColumn, held: ReadonlyArray<InitiativeTaskId>) => {
      keyboardTarget = null;
      home = from;
      queued = held;
    },
  };
}
