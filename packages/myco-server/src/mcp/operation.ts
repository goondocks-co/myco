import { isRefusal, type Decoded, type ObjectSchema, type Refusal } from '@goondocks/myco-shared/contract';
import { ToolError } from './validate.js';

function toolRefusal<Code extends string>(statuses: Record<Code, number>, refusal: Refusal<Code>): never {
  throw new ToolError(statuses[refusal.code] < 500 ? 'invalid_input' : 'tool_call_failed', `${refusal.code}: ${refusal.message}`);
}

export function toolOperation<Q extends ObjectSchema, S extends ObjectSchema, Code extends string>(
  inputSchema: Q, answerSchema: S, statuses: Record<Code, number>,
) {
  type Arguments = Partial<Record<keyof Decoded<Q>, unknown>>;
  return <Input extends object, Access>(
    admit: (raw: Arguments) => Promise<{ input: Input } | Refusal<Code>>,
    handle: (input: Input, access: Access) => Promise<Decoded<S> | Refusal<Code>>,
  ) => {
    const handler = async (raw: Arguments, access: Access) => {
      const admitted = await admit(raw);
      const result = isRefusal(admitted) ? admitted : await handle(admitted.input, access);
      return isRefusal(result) ? toolRefusal(statuses, result) : result;
    };
    return Object.assign(handler, { inputSchema, answerSchema });
  };
}
