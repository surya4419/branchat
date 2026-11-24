import { createFakeLlm } from './fakeLlm';

/** One fake LLM shared by the jest.mock factory and the tests. */
export const llm = createFakeLlm();
