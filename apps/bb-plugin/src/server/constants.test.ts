import { expect, it } from 'vitest';
import * as protocol from '../../../../packages/protocol/src/bb-plugin.ts';
import { PAGE_KEY_HEADER, PAGE_KEY_META, PLUGIN_ID, PUBLIC_ORIGIN_ATTR, ROUTES } from './constants.ts';
import manifest from '../../manifest.json' with { type: 'json' };

it('the plugin serves the routes and names the client build expects', () => {
  expect(PLUGIN_ID).toBe(protocol.PLUGIN_ID);
  expect(manifest.name).toBe(`bb-plugin-${PLUGIN_ID}`);
  expect(manifest.bb.name).toBe(protocol.PLUGIN_NAME);
  expect(PAGE_KEY_HEADER).toBe(protocol.PAGE_KEY_HEADER);
  expect(PAGE_KEY_META).toBe(protocol.PAGE_KEY_META);
  expect(PUBLIC_ORIGIN_ATTR).toBe(protocol.PUBLIC_ORIGIN_ATTR);
  for (const [name, path] of Object.entries(ROUTES)) expect(protocol.PLUGIN_ROUTES.root + path).toBe(protocol.PLUGIN_ROUTES[name as keyof typeof ROUTES]);
});
