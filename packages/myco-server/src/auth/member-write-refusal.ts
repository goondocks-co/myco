export class MemberWriteRefused extends Error {
  constructor(readonly stillMember = false) { super('member no longer holds the write authority'); }
}

export class ResourceWriteRefused extends Error {}

/** A known admission refusal remains distinct from a store failure. `resourceChanged` says the actor's authority still held and what they acted on did not. */
export async function memberWriteOutcome<T>(write: () => Promise<T>): Promise<{ admitted: true; value: T } | { admitted: false; resourceChanged: boolean }> {
  try { return { admitted: true, value: await write() }; }
  catch (error) {
    if (error instanceof MemberWriteRefused || error instanceof ResourceWriteRefused) return { admitted: false, resourceChanged: error instanceof ResourceWriteRefused };
    throw error;
  }
}
