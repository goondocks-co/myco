import { LAST_ADMITTED_RETIREMENTS } from './schema-vNEXT-admitted-retirements.js';

/** Telemetry creator scoping adds a key-scoped dependency index before the requeue table and triggers. */
export const NEXT_TELEMETRY_DEPENDENCY_KEY = LAST_ADMITTED_RETIREMENTS + 1;
export const NEXT_TELEMETRY_REQUEUE = NEXT_TELEMETRY_DEPENDENCY_KEY + 1;
export const LAST_TELEMETRY_SCOPE = NEXT_TELEMETRY_REQUEUE;
