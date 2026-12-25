const REDACTED = "[redacted]";

/**
 * From a secret's label to its value. Inside a quoted key any words may follow the label. Outside
 * quotes only naming words may, so `Token exchange failed: timeout` keeps its reason. A quote after
 * a space opens something else, as in `Unexpected token ':'`.
 */
const TO_VALUE =
  /(?:(?:[^"'\\\r\n:=]|(?<=\w)'(?=\w)){0,256}(?<!\s)\\*["']|[\w-]{0,64}(?: (?:key|value|string|text|header|field)){0,2})\s*[:=]+>?\s*/
    .source;

/**
 * What comes right before a secret value. The first group marks the headers whose whole line is
 * secret. An error's own name, such as `TokenExpiredError:`, is not a label.
 */
const SECRET_LABEL = new RegExp(
  `(authorization|cookies?)${TO_VALUE}|` +
    /(?:token|secret|password|passwd|passphrase|credential|(?:api|access|private)[ _-]?key)(?![\w-]{0,64}(?:error|exception)\b)/
      .source +
    `${TO_VALUE}(?:(?:basic|bearer)\\s+)?|\\bbearer\\s+`,
  "gi",
);

/**
 * Where the value at `start` ends. A quote inside a quoted value has more backslashes than the
 * quotes around it, also when the text is itself escaped JSON.
 */
function valueEnd(text: string, start: number, wholeLine: boolean): number {
  const opening = /(\\*)(["'`])/y;
  opening.lastIndex = start;
  const opened = opening.exec(text);
  if (opened === null) {
    const unquoted = wholeLine ? /[^\r\n]*/y : /[^\s"']*/y;
    unquoted.lastIndex = start;
    unquoted.exec(text);
    return unquoted.lastIndex;
  }
  const depth = opened[1]!.length;
  const quotes = /(?<!\\)(\\*)(["'`])/g;
  quotes.lastIndex = opening.lastIndex;
  for (let quote = quotes.exec(text); quote !== null; quote = quotes.exec(text)) {
    if (quote[2] === opened[2] && quote[1]!.length % (2 * (depth + 1)) === depth) {
      return quotes.lastIndex;
    }
  }
  return text.length;
}

function redactLabelled(text: string): string {
  let redacted = "";
  let end = 0;
  for (const label of text.matchAll(SECRET_LABEL)) {
    const start = label.index + label[0].length;
    // Part of the value before it.
    if (start < end) continue;
    redacted += text.slice(end, start);
    end = valueEnd(text, start, label[1] !== undefined);
    if (end > start) redacted += REDACTED;
  }
  return redacted + text.slice(end);
}

/**
 * Removes what an error can give away when the user shares it: hosts, which can name private
 * machines, and values that a label or prefix marks as secret. Never goes by length, so ids stay.
 * Long text must stay cheap, so no pattern may scan the same part over and over.
 * The boot failure page uses this, so it imports nothing.
 */
export function redactErrorDetails(text: string): string {
  const unlabelled = text.replace(
    /-----BEGIN [A-Z ]{0,32}PRIVATE KEY-----[\s\S]*?(?:-----END[^-]{0,40}-----|$)/g,
    REDACTED,
  );
  return (
    redactLabelled(unlabelled)
      // A password in a URL can hold any character but a slash.
      .replace(/[a-z\d+.-]{1,32}:\/\/(?:[^\s/]*@)?[^\s/?#'"()\\]+/gi, "")
      // Pairing tokens live in query strings and hashes. A line and column after one stay.
      .replace(/[?#][^\s'"()]+/g, (part) =>
        part.includes("=") ? (/(?::\d+){1,2}$/.exec(part)?.[0] ?? "") : part,
      )
      // The bounds keep a long line without spaces cheap. What follows a drive or scheme is a path.
      .replace(/[^\s:@/"'()]{1,256}:(?!\/\/|(?<=\b[a-z]:)[/\\])[^\s@]{1,256}@/gi, `${REDACTED}@`)
      .replace(/eyJ[\w-]{8,}(?:\.[\w-]+)*/g, REDACTED)
      .replace(
        /(?<![A-Za-z\d])(?:sk-|[sr]k_(?:live|test)_|gh[a-z]_|github_pat_|glpat-|npm_|lin_api_|xox[a-z]-|A[KS]IA(?=[A-Z\d]{12})|AIza)[\w-]+/g,
        REDACTED,
      )
  );
}
