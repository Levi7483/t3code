import type { CollisionDetection, KeyboardCoordinateGetter, UniqueIdentifier } from "@dnd-kit/core";
import { pointerWithin } from "@dnd-kit/core";
import { hasSortableData } from "@dnd-kit/sortable";
import {
  INITIATIVE_BOARD_COLUMNS,
  type InitiativeBoardColumn,
} from "@t3tools/client-runtime/initiative-board";

export const columnDropId = (column: InitiativeBoardColumn) => `column:${column}`;

export const columnOfDropId = (id: string | number) =>
  INITIATIVE_BOARD_COLUMNS.find((column) => columnDropId(column) === id);

/** Where a dragged card would land. The keyboard goes by place in To do, so no height matters. */
export function createBoardDrag() {
  let keyboardTarget: UniqueIdentifier | null = null;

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

  /** The column under the pointer, or in To do the card under it or nearest to it. */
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
    if (column.id !== columnDropId("todo")) return [column];
    const { y } = pointerCoordinates;
    return droppableContainers
      .flatMap((entry) => {
        const rect = isColumn(entry) ? undefined : droppableRects.get(entry.id);
        return rect === undefined
          ? []
          : [{ id: entry.id, distance: Math.max(rect.top - y, y - rect.bottom, 0) }];
      })
      .sort((left, right) => left.distance - right.distance)
      .slice(0, 1);
  };

  return {
    moveByOne,
    findTarget,
    start: () => {
      keyboardTarget = null;
    },
  };
}
