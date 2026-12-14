import * as z from 'zod/mini';
import type { UnknownWord } from './member-protocol.js';

export type Decoded<S extends z.ZodMiniType> = z.infer<S>;
export type ObjectSchema = z.ZodMiniObject;
export const unknownValue = z.pipe(z.string(), z.transform((text): UnknownWord => ({ kind: 'unknown', text })));
export type UnknownValue = UnknownWord;
export const label = (value: string | UnknownValue) => typeof value === 'string' ? value : value.text;

/** The schema of one closed set of words; a receiver passes `unknownValue` so a word it does not know is kept, not refused. */
export const wordSchema = <Other extends z.ZodMiniType = never>(other?: Other) =>
  <const V extends readonly string[]>(values: V) => other ? z.union([z.enum(values), other]) : z.enum(values);

export type Refusal<Code extends string = string> = { kind: 'refused'; code: Code; message: string };
export const isRefusal = <Code extends string>(value: object | Refusal<Code>): value is Refusal<Code> =>
  'kind' in value && value.kind === 'refused';
