import type { QuestionPosition as Place } from "@t3tools/client-runtime/question-position";
import { useGT, useLocale } from "gt-react";

/** "3/25" on screen, "Question 3 of 25" for a screen reader. */
export function QuestionPosition({ place }: { readonly place: Place }) {
  const gt = useGT();
  const locale = useLocale();
  const position = place.position.toLocaleString(locale);
  const total = place.total.toLocaleString(locale);
  if (place.isAbout) return gt`Question ${{ position }} of about ${{ total }}`;
  return (
    // Without a positioned parent, the hidden text would make the page around a scroller scroll too.
    <span className="relative">
      <span aria-hidden dir="ltr">
        {position}/{total}
      </span>
      <span className="sr-only">{gt`Question ${{ position }} of ${{ total }}`}</span>
    </span>
  );
}
