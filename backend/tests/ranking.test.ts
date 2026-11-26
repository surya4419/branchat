import { HybridRanker, keywordScore } from '../src/utils/ranking';
import { tokenize } from '../src/utils/text';
import { fakeEmbedding } from './fakeLlm';

interface Doc {
  id: string;
  text: string;
  withEmbedding?: boolean;
}

function rank(docs: Doc[], query: string, k = 3, threshold = 0.5) {
  const ranker = new HybridRanker<Doc>({ query, queryEmbedding: fakeEmbedding(query), k, semanticThreshold: threshold });
  for (const doc of docs) ranker.add(doc, doc.withEmbedding === false ? undefined : fakeEmbedding(doc.text), doc.text);
  return ranker.results();
}

describe('keywordScore', () => {
  it('counts distinct matched terms and saturates repeated terms', () => {
    const terms = new Set(tokenize('terraform remote state'));
    const once = keywordScore('terraform remote state backends', terms);
    const repeated = keywordScore('terraform terraform terraform remote state', terms);
    expect(once.matched).toBe(3);
    expect(repeated.matched).toBe(3);
    expect(repeated.score).toBeGreaterThan(once.score);
    expect(repeated.score).toBeLessThanOrEqual(1);
  });

  it('is zero for no overlap or an empty query', () => {
    expect(keywordScore('completely unrelated words', new Set(['kubernetes'])).matched).toBe(0);
    expect(keywordScore('anything', new Set()).score).toBe(0);
  });
});

describe('HybridRanker', () => {
  it('finds a document by meaning even without a keyword match', () => {
    // Same words in a different order embed identically with the bag-of-words fake, but
    // share only one query term, so keyword matching alone would reject it.
    const results = rank([{ id: 'a', text: 'pods nodes scheduler cluster orchestration' }], 'cluster orchestration scheduler nodes pods', 3, 0.5);
    expect(results.map((r) => r.item.id)).toEqual(['a']);
    expect(results[0].semantic).toBeGreaterThan(0.9);
  });

  it('finds a document by keywords when it has no embedding at all', () => {
    const results = rank(
      [
        { id: 'noembed', text: 'quokka habitat conservation notes', withEmbedding: false },
        { id: 'other', text: 'gardening and soil composition' },
      ],
      'quokka habitat'
    );
    expect(results.map((r) => r.item.id)).toEqual(['noembed']);
    expect(results[0].semantic).toBe(0);
    expect(results[0].keyword).toBeGreaterThan(0);
  });

  it('ranks a document that matches both ways above one that matches only one way', () => {
    const query = 'react hooks state management';
    const results = rank(
      [
        { id: 'semantic-only', text: 'management state hooks', withEmbedding: true },
        { id: 'both', text: 'react hooks state management guide' },
        { id: 'keyword-only', text: 'react hooks state management', withEmbedding: false },
      ],
      query
    );
    expect(results[0].item.id).toBe('both');
    expect(results.map((r) => r.item.id)).toContain('keyword-only');
  });

  it('rejects a single incidental keyword and anything below the semantic threshold', () => {
    const results = rank([{ id: 'x', text: 'python flask tutorial for beginners' }], 'python machine learning pipelines deployment');
    expect(results).toEqual([]);
  });

  it('accepts a one-word query that matches a keyword', () => {
    const results = rank([{ id: 'x', text: 'notes about kubernetes', withEmbedding: false }], 'kubernetes');
    expect(results.map((r) => r.item.id)).toEqual(['x']);
  });

  it('returns at most k results and still finds the best one in a large stream', () => {
    const ranker = new HybridRanker<string>({
      query: 'distinctive needle phrase',
      queryEmbedding: fakeEmbedding('distinctive needle phrase'),
      k: 3,
      semanticThreshold: 0.5,
    });
    // The needle comes first (the oldest), followed by 20 000 unrelated candidates.
    ranker.add('needle', fakeEmbedding('distinctive needle phrase'), 'distinctive needle phrase');
    for (let i = 0; i < 20000; i++) {
      const text = `filler number ${i} about unrelated subjects`;
      ranker.add(`filler-${i}`, fakeEmbedding(text), text);
    }
    const results = ranker.results();
    expect(results.length).toBeLessThanOrEqual(3);
    expect(results[0].item).toBe('needle');
  });
});
