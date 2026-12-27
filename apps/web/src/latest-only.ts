/**
 * A loader whose newest call wins. Answers can overtake each other (another
 * stage picked, two updates in quick succession), and an older one landing
 * last would put old data back on screen. An overtaken call settles with the
 * newest one, so whoever awaits it sees the data there.
 */
export function latestOnly<A extends unknown[], T>(
  fetch: (...args: A) => Promise<T>,
  apply: (data: T) => unknown,
): (...args: A) => Promise<unknown> {
  let newest: Promise<unknown> | undefined;
  return (...args) => {
    const call: Promise<unknown> = fetch(...args).then(
      (data) => (call === newest ? apply(data) : newest),
      (err) => {
        if (call === newest) throw err;
        return newest;
      },
    );
    newest = call;
    return call;
  };
}
