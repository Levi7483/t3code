/**
 * Removes what an error can give away when the user shares it: hosts, which can name private
 * machines, and values that a label or prefix marks as secret. Never goes by length, so ids stay.
 * The boot failure page uses this, so it imports nothing.
 */
export function redactErrorDetails(text: string): string {
  return (
    text
      .replace(/\b[a-z][\w+.-]*:\/\/[^\s/?#'"()]+/gi, "")
      // Pairing tokens live in query strings and hashes.
      .replace(/[?#][^\s'"()]*=[^\s'"()]*?((?::\d+){1,2})?(?=[\s'"()]|$)/g, "$1")
      .replace(
        /\b(authorization\\?["']?\s*[:=]\s*\\?["']?)(?:[a-z][\w-]*[ \t]+)?[^\s"',;]+/gi,
        "$1[redacted]",
      )
      .replace(/\b(bearer\s+)[^\s"',;]+/gi, "$1[redacted]")
      .replace(
        /((?:token|secret|password|api[ _-]?key)\\?["']?\s*[:=]\s*\\?)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi,
        "$1[redacted]",
      )
      // The bounds keep a long line without spaces from being scanned over and over.
      .replace(/[^\s:@/"'()]{1,256}:[^\s@]{1,256}@/g, "[redacted]@")
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[redacted]")
      .replace(/\b(?:sk-|gh[a-z]_|github_pat_|xox[a-z]-)[\w-]+/g, "[redacted]")
  );
}
