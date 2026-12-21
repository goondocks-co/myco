import { withOperatorLock } from '../runtime/operator-lock.js';

/** Serialize hosted operator changes, including nested record and staging writes. */
export function withCloudflareOperation<T>(mycoHome: string | undefined, operation: () => Promise<T>): Promise<T>;
export function withCloudflareOperation<T>(mycoHome: string | undefined, operation: () => T): T;
export function withCloudflareOperation<T>(mycoHome: string | undefined, operation: () => T | Promise<T>): T | Promise<T> {
  return withOperatorLock(mycoHome, 'cloudflare', operation);
}

/** Hold ownership across every asynchronous step of a hosted lifecycle command. */
export function cloudflareOperation<Options extends { mycoHome?: string }, Result>(
  operation: (options: Options) => Promise<Result>,
): (options: Options) => Promise<Result> {
  return async (options) => withCloudflareOperation(options.mycoHome, () => operation(options));
}
