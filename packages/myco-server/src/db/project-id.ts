const PROJECT_ID_CHARACTERS = 'A-Za-z0-9._-';
const PROJECT_ID_MAX_LENGTH = 64;
const INVALID_PROJECT_ID_CHARACTER = new RegExp(`[^${PROJECT_ID_CHARACTERS}]`);

export const isProjectId = (id: string): boolean =>
  id.length > 0 && id.length <= PROJECT_ID_MAX_LENGTH && id !== '.' && id !== '..' && !INVALID_PROJECT_ID_CHARACTER.test(id);

/** The project-id grammar as SQL over a column expression. */
export const projectIdGrammar = (column: string): string => `${column} NOT GLOB '*[^${PROJECT_ID_CHARACTERS}]*' AND length(${column}) BETWEEN 1 AND ${PROJECT_ID_MAX_LENGTH} AND ${column} NOT IN ('.', '..')`;
export const PROJECT_ID_GRAMMAR = projectIdGrammar('project_id');
