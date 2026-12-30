import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as constants from './constants.ts';

// The client build reads these from packages/protocol; the package carries its own copy.
const protocol = readFileSync(new URL('../../../../packages/protocol/src/bb-plugin.ts', import.meta.url), 'utf8');

it('matches the names the client build uses', () => {
  for (const name of ['PLUGIN_ID', 'PAGE_KEY_HEADER', 'PAGE_KEY_META', 'PUBLIC_ORIGIN_ATTR', 'PAGE_ENDED_HEADER'] as const) {
    const value = constants[name];
    expect(protocol, name).toMatch(new RegExp(`export const ${name} = '${value}';`));
  }
});
