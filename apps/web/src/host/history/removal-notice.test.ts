import { describe, expect, it } from 'vitest';
import { removalMessage } from './removal-notice.ts';

describe('the deletion message', () => {
  it('says who deleted this line, varying only the noun as History does', () => {
    expect(removalMessage('Ben', true)).toBe('Ben deleted this line');
    expect(removalMessage('Scribe', true, 1)).toBe('Scribe deleted this line');
    expect(removalMessage('Ben', true, 3)).toBe('Ben deleted these lines');
    expect(removalMessage('Ben', false)).toBe('Ben deleted this text');
  });
});
