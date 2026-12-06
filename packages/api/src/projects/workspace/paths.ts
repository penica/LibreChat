/** Parse an untrusted, slash-separated path before it reaches any filesystem API. */
export function workspaceSegments(path: string): string[] | null {
  const segments = path.split('/');
  if (
    segments.some(
      (part) =>
        part === '' ||
        part === '.' ||
        part === '..' ||
        part.includes('\\') ||
        part.includes(':') ||
        [...part].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
    )
  ) {
    return null;
  }
  return segments;
}
