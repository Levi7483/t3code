import { closestCenter, type CollisionDetection, pointerWithin } from "@dnd-kit/core";
import {
  INITIATIVE_BOARD_COLUMNS,
  type InitiativeBoardColumn,
} from "@t3tools/client-runtime/initiative-board";

export const columnDropId = (column: InitiativeBoardColumn) => `column:${column}`;

export const columnOfDropId = (id: string | number) =>
  INITIATIVE_BOARD_COLUMNS.find((column) => columnDropId(column) === id);

/**
 * Where a dragged card would land: the column under the pointer, or in To do the nearest card. The
 * keyboard moves between the cards of To do only.
 */
export const boardCollisions: CollisionDetection = (args) => {
  const isColumn = ({ id }: { readonly id: string | number }) => columnOfDropId(id) !== undefined;
  const nearestCard = () =>
    closestCenter({
      ...args,
      droppableContainers: args.droppableContainers.filter((entry) => !isColumn(entry)),
    });
  if (args.pointerCoordinates === null) return nearestCard();
  const [column] = pointerWithin({
    ...args,
    droppableContainers: args.droppableContainers.filter(isColumn),
  });
  if (column === undefined) return [];
  return column.id === columnDropId("todo") ? nearestCard() : [column];
};
