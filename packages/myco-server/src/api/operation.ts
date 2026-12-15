import { isRefusal, type Decoded, type ObjectSchema, type Refusal } from '@goondocks/myco-shared/contract';
import type { OwnerContext } from '../context.js';
import type { ServerEnv } from '../core/adapters.js';

export function refusalResponse<Code extends string>(statuses: Record<Code, number>, refusal: Refusal<Code>) {
  const status = statuses[refusal.code];
  return Response.json({ error: status === 400 ? 'bad_request' : refusal.code, reasonCode: refusal.code, reason: refusal.message }, { status });
}

export function ownerOperation<S extends ObjectSchema, Code extends string>(answerSchema: S, statuses: Record<Code, number>, success = 200) {
  return <Input extends object>(
    admit: (env: ServerEnv, ctx: OwnerContext) => Promise<Input | Response | Refusal<Code>>,
    handle: (env: ServerEnv, ctx: OwnerContext, input: Input) => Promise<Decoded<S> | Refusal<Code>>,
  ) => {
    const handler = async (env: ServerEnv, ctx: OwnerContext) => {
      const input = await admit(env, ctx);
      if (input instanceof Response) return input;
      const result = isRefusal(input) ? input : await handle(env, ctx, input);
      return isRefusal(result) ? refusalResponse(statuses, result) : Response.json(result, { status: success });
    };
    return Object.assign(handler, { answerSchema });
  };
}
