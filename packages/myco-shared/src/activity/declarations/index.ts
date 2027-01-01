import type { ToolDeclaration } from '../contract.js';
import { HYPHA } from './hypha.js';
import { MYCO } from './myco.js';
import { ROUTR } from './routr.js';

/** Every tool whose calls Myco tells apart. To add one, add its file and name it here. */
export const DECLARATIONS: readonly ToolDeclaration[] = [MYCO, HYPHA, ROUTR];
