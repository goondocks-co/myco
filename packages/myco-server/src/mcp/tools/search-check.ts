import { isRefusal } from '@goondocks/myco-shared/contract';
import { SEARCH_CHECK_REFUSAL_STATUS, type SearchCheckRefusal } from '@goondocks/myco-shared/search-check';
import { searchCheckContract } from '@goondocks/myco-shared/search-check-contract';
import type { ToolReader } from '../../auth/operation-handler.js';
import { questionAsk, searchCheck, type QuestionAsk } from '../../core/search-check.js';
import type { ToolChange } from '../../core/tool-changes.js';
import { toolOperation } from '../operation.js';

/** The call that puts each refusal right. */
const NEXT: Partial<Record<SearchCheckRefusal['code'], string>> = {
  invalid_question: 'myco_spores {"project":"<project id>","op":"retrieval_question_add","question":"<the question>","answer_type":"spore","answer_id":"<id>"}',
  question_too_long: 'myco_spores {"project":"<project id>","op":"retrieval_question_add","question":"<a shorter question>","answer_type":"spore","answer_id":"<id>"}',
  too_many_questions: 'myco_spores {"project":"<project id>","op":"retrieval_question_remove","question_id":"<an id from retrieval_check>"}',
  answer_required: 'myco_spores {"project":"<project id>","op":"retrieval_question_add","question":"<the question>","answer_type":"spore","answer_id":"<id>"}',
  answer_not_found: 'myco_search {"project":"<project id>","query":"<words the answer uses>"}',
  section_required: 'myco_search {"project":"<project id>","query":"<words the section uses>","type":"plan"}, then repeat this with answer_section set to that hit\'s section heading',
  question_not_found: 'myco_cortex {"project":"<project id>","op":"retrieval_check"}',
  no_questions: 'myco_spores {"project":"<project id>","op":"retrieval_question_add","question":"<the question>","answer_type":"spore","answer_id":"<id>"}',
};
const withNext = <Result extends object>(result: Result | SearchCheckRefusal): Result | SearchCheckRefusal => {
  if (!isRefusal(result)) return result;
  const refusal = result as SearchCheckRefusal, next = NEXT[refusal.code];
  return next === undefined ? refusal : { ...refusal, message: `${refusal.message} Next call: ${next}` };
};

const { options, check, requested, added, removed } = searchCheckContract;
export const retrievalCheckTool = toolOperation(options.check, check, SEARCH_CHECK_REFUSAL_STATUS)(
  async () => ({ input: {} }), (_input, { db, key }: ToolReader) => searchCheck(db, key));
export const retrievalCheckNowTool = toolOperation(options.request, requested, SEARCH_CHECK_REFUSAL_STATUS)(
  async () => ({ input: {} }), async (_input, { request }: ToolChange<'requestSearchCheck'>) => withNext(await request()));
export const retrievalQuestionAddTool = toolOperation(options.add, added, SEARCH_CHECK_REFUSAL_STATUS)(
  async ({ question, answer_type: kind, answer_id: id, answer_section: section }) => withNext(questionAsk({ question, kind, id, section })),
  async (ask: QuestionAsk, { add }: ToolChange<'addSearchQuestion'>) => withNext(await add(ask)));
export const retrievalQuestionRemoveTool = toolOperation(options.remove, removed, SEARCH_CHECK_REFUSAL_STATUS)(
  async ({ question_id: id }) => ({ input: { id: typeof id === 'string' ? id : '' } }),
  async ({ id }: { id: string }, { remove }: ToolChange<'removeSearchQuestion'>) => withNext(await remove(id)));
