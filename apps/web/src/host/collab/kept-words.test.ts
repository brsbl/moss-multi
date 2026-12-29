import { describe, expect, it } from 'vitest';
import { parseKeptWords } from '@moss-multi/protocol/kept-words';
import { dismissKeptWords, heardKeptWords, keptWordsOf, KEPT_WORDS_PER_NOTE, KEPT_WORDS_TTL_MS, onKeptWords } from './kept-words.ts';

const ada = { principalId: 'p-ada', name: 'Ada', isAgent: false };
const ben = { principalId: 'p-ben', name: 'Ben', isAgent: false };
const event = (clock: number, at = 1_000) => ({ t: 'kept-words' as const, block: { client: 7, clock }, writers: [ben], deletedBy: ada, at });

describe('kept words', () => {
  it('parses only a well-formed event', () => {
    expect(parseKeptWords(event(1))).toEqual(event(1));
    expect(parseKeptWords({ ...event(1), writers: [] })).toBeNull();
    expect(parseKeptWords({ ...event(1), block: { client: -1, clock: 0 } })).toBeNull();
    expect(parseKeptWords({ ...event(1), deletedBy: null })).toEqual({ ...event(1), deletedBy: null });
    expect(parseKeptWords({ ...event(1), t: 'ack' })).toBeNull();
  });

  it('says whose words were kept and who removed the block, from each side', () => {
    const seen: string[] = [];
    const off = onKeptWords((entry) => seen.push(entry.docId));
    const forBen = heardKeptWords('d1', event(1), 'p-ben', 'k1', 1_000);
    const forAda = heardKeptWords('d2', event(1), 'p-ada', null, 1_000);
    off();
    expect(forBen).toMatchObject({ mine: true, byMe: false, nodeKey: 'k1', deletedBy: ada });
    expect(forAda).toMatchObject({ mine: false, byMe: true, nodeKey: null });
    expect(seen).toEqual(['d1', 'd2']);
    dismissKeptWords('d1');
    dismissKeptWords('d2');
  });

  it('keeps one entry per block, a bounded list, and lets old ones lapse', () => {
    for (let i = 0; i < KEPT_WORDS_PER_NOTE + 5; i++) heardKeptWords('d3', event(i), null, null, 1_000);
    heardKeptWords('d3', event(KEPT_WORDS_PER_NOTE + 4), null, null, 1_000);
    expect(keptWordsOf('d3', 1_000)).toHaveLength(KEPT_WORDS_PER_NOTE);
    dismissKeptWords('d3', { client: 7, clock: KEPT_WORDS_PER_NOTE + 4 });
    expect(keptWordsOf('d3', 1_000)).toHaveLength(KEPT_WORDS_PER_NOTE - 1);
    expect(keptWordsOf('d3', 1_000 + KEPT_WORDS_TTL_MS)).toHaveLength(0);
  });
});
