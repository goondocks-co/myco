import type { ToolDeclaration } from '../contract.js';
import { MYCO } from './myco.js';

/** Every tool whose calls Myco tells apart. To add one, add its file and name it here. */
export const DECLARATIONS: readonly ToolDeclaration[] = [MYCO];
