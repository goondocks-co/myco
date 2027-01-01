import type { ToolDeclaration } from '../contract.js';
import hypha from './hypha.json';
import myco from './myco.json';
import routr from './routr.json';

/** Every tool whose calls Myco tells apart. To add one, add its file and name it here. */
export const DECLARATIONS: readonly ToolDeclaration[] = [myco, hypha, routr];
