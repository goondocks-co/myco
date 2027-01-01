import type { PluginManifest } from '../contract.js';
import hypha from './hypha.json';
import myco from './myco.json';
import routr from './routr.json';

/** The plugins that come with Myco. To add one, add its manifest and name it here. */
export const PLUGINS: readonly PluginManifest[] = [myco, hypha, routr];
