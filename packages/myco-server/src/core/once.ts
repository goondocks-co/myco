/** A read made when it is first asked for and answered from then on; one that failed is made again. */
export function once<T>(read: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => answer ??= read().catch(error => { answer = undefined; throw error; });
}
