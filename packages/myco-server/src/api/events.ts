import { eventOperation } from '../auth/operation-handler.js';

/** `POST /events`: one captured event, answered with what became of it. */
export const handleEvents = eventOperation(result => Response.json(result));
