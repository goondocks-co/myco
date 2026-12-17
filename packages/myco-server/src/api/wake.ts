/**
 * An owner's wake: run the Deployment's housekeeping now and answer what it did.
 *
 * The same tick a target's own timer delivers, asked for by a person — the
 * button on the Operations page and the parity harness both drive it here.
 */
import { administerServer } from '../auth/operation-handler.js';

export const handleWake = administerServer('wake', () => undefined);
