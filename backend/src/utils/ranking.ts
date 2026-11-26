import { cosineSimilarity, tokenize } from './text';

/**
 * Hybrid retrieval: every candidate is scored two ways, by meaning (cosine similarity of
 * embeddings) and by keywords (how many query terms it contains), and the two rankings are
 * merged with Reciprocal Rank Fusion. Candidates are streamed through one at a time and only
 * a bounded pool is kept, so memory use stays flat however much data is scanned.
 */

const RRF_K = 60;

export interface HybridOptions {
  /** Query embedding. Without it only keyword ranking is used. */
  queryEmbedding?: number[];
  /** Query text, used for keyword matching. */
  query: string;
  /** Number of results to return. */
  k: number;
  /** Minimum cosine similarity for a candidate to count as a semantic match. */
  semanticThreshold: number;
}

export interface Ranked<T> {
  item: T;
  /** Cosine similarity (0 when the candidate has no embedding). */
  semantic: number;
  /** Keyword score from 0 to 1. */
  keyword: number;
  /** Fused rank score. Only meaningful for ordering. */
  fused: number;
}

interface Entry<T> {
  item: T;
  semantic: number;
  keyword: number;
}

/** Keeps only the best `cap` entries by a numeric key, trimming lazily. */
class BoundedTop<T> {
  private entries: Array<Entry<T>> = [];
  constructor(
    private readonly cap: number,
    private readonly key: (e: Entry<T>) => number
  ) {}

  push(entry: Entry<T>): void {
    this.entries.push(entry);
    if (this.entries.length >= this.cap * 2) this.trim();
  }

  private trim(): void {
    this.entries.sort((a, b) => this.key(b) - this.key(a));
    this.entries.length = Math.min(this.entries.length, this.cap);
  }

  sorted(): Array<Entry<T>> {
    this.trim();
    return this.entries;
  }
}

/**
 * Keyword score of a text for a set of query terms: the fraction of terms present, each
 * weighted by a saturating term frequency. Returns the number of distinct terms matched too.
 */
export function keywordScore(text: string, terms: Set<string>): { score: number; matched: number } {
  if (terms.size === 0) return { score: 0, matched: 0 };
  const counts = new Map<string, number>();
  for (const word of tokenize(text)) {
    if (terms.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  let sum = 0;
  counts.forEach((count) => {
    sum += count / (count + 1.2);
  });
  return { score: Math.min(1, sum / terms.size), matched: counts.size };
}

export class HybridRanker<T> {
  private readonly terms: Set<string>;
  private readonly pool: number;
  private readonly bySemantic: BoundedTop<T>;
  private readonly byKeyword: BoundedTop<T>;

  constructor(private readonly options: HybridOptions) {
    this.terms = new Set(tokenize(options.query));
    this.pool = Math.max(options.k * 4, 20);
    this.bySemantic = new BoundedTop<T>(this.pool, (e) => e.semantic);
    this.byKeyword = new BoundedTop<T>(this.pool, (e) => e.keyword);
  }

  /** Offer one candidate. `embedding` may be missing, in which case only keywords can match it. */
  add(item: T, embedding: ArrayLike<number> | undefined, text: string): void {
    const { queryEmbedding, semanticThreshold } = this.options;
    const semantic = queryEmbedding && embedding && embedding.length > 0 ? cosineSimilarity(queryEmbedding, embedding) : 0;
    const entry: Entry<T> = { item, semantic, keyword: 0 };

    if (semantic >= semanticThreshold) {
      this.bySemantic.push(entry);
    }

    if (this.terms.size > 0) {
      const { score, matched } = keywordScore(text, this.terms);
      // Require two matching terms, or the only term of a one-word query.
      if (matched >= 2 || (this.terms.size === 1 && matched === 1)) {
        entry.keyword = score;
        this.byKeyword.push(entry);
      }
    }

  }

  /** The best `k` candidates, best first. */
  results(): Array<Ranked<T>> {
    const fused = new Map<Entry<T>, number>();
    const credit = (list: Array<Entry<T>>) =>
      list.forEach((entry, index) => fused.set(entry, (fused.get(entry) ?? 0) + 1 / (RRF_K + index + 1)));

    credit(this.bySemantic.sorted());
    credit(this.byKeyword.sorted());

    return Array.from(fused.entries())
      .map(([entry, score]) => ({ item: entry.item, semantic: entry.semantic, keyword: entry.keyword, fused: score }))
      .sort((a, b) => b.fused - a.fused || b.semantic - a.semantic)
      .slice(0, this.options.k);
  }
}
