import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as protocol from '../../../../packages/protocol/src/bb-plugin.ts';
import * as constants from './constants.ts';

// The client build reads these from packages/protocol; the package carries its own copy, and its page in bb (app.tsx)
// its own, since bb builds that file alone.
const app = readFileSync(new URL('../app/app.tsx', import.meta.url), 'utf8');
const manifest = JSON.parse(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8')) as { bb: { name: string } };
const appConstant = (name: string) => new RegExp(`const ${name} = '([^']*)';`).exec(app)?.[1];

it('matches the names the client build uses', () => {
  for (const name of ['PLUGIN_ID', 'PAGE_KEY_HEADER', 'PAGE_KEY_META', 'PUBLIC_ORIGIN_ATTR', 'PAGE_ENDED_HEADER'] as const) {
    expect(constants[name], name).toBe(protocol[name]);
  }
});

it('serves every route at the path the client build calls', () => {
  const { root, ...routes } = protocol.PLUGIN_ROUTES;
  expect(root).toBe(`/api/v1/plugins/${constants.PLUGIN_ID}/http`);
  expect(Object.keys(constants.ROUTES).sort()).toEqual(Object.keys(routes).sort());
  for (const [name, path] of Object.entries(routes)) expect(root + constants.ROUTES[name as keyof typeof constants.ROUTES], name).toBe(path);
});

it("frames the page, and hears its messages, at the names the client build uses", () => {
  expect(appConstant('PAGE')).toBe(protocol.PLUGIN_ROUTES.page);
  expect(appConstant('PATH_MESSAGE')).toBe(protocol.PATH_MESSAGE);
  expect(`/plugins/${protocol.PLUGIN_ID}/${appConstant('PANEL')}`).toBe(protocol.PANEL_PATH);
  expect(app).toContain(`id: '${appConstant('PANEL')}', title: '${protocol.PLUGIN_NAME}'`);
  expect(manifest.bb.name).toBe(protocol.PLUGIN_NAME);
});
