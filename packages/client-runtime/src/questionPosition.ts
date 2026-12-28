/** Where a question stands in an interview. */
export interface QuestionPosition {
  readonly position: number;
  readonly total: number;
  /** The total may still change. */
  readonly isAbout: boolean;
}

const POSITION =
  /^\s*(\d{1,3})\s*\/\s*(~\s*|about\s+)?(\d{1,3})(?:[:.)]?\s+(?:[-–—·]\s+)?|[:.)]?$)/i;

/**
 * An agent's question tool holds a few questions at a time, so an agent that plans a longer
 * interview starts each header with its place in all of it: "5/12 Layout", or "5/~12 Layout".
 */
export function splitQuestionHeader(header: string): {
  readonly title: string;
  readonly position: QuestionPosition | null;
} {
  const match = POSITION.exec(header);
  const position = Number(match?.[1]);
  const total = Number(match?.[3]);
  // "24/7 support" is no place.
  if (match === null || position < 1 || position > total) return { title: header, position: null };
  return {
    title: header.slice(match[0].length),
    position: { position, total, isAbout: match[2] !== undefined },
  };
}
