// @vitest-environment jsdom
// The clipboard scanner on the bb plugin's host, whose pictures load through /m-api?p=… (platform/bb-plugin.ts).
import { expect, it, vi } from 'vitest';

vi.mock('../platform/index.ts', async () => {
  const { bbPluginPlatform } = await import('../platform/bb-plugin.ts');
  return { platform: bbPluginPlatform, appShareToken: () => null };
});

const { webAssetUrl, webAssetsInHtml } = await import('./web-asset-url.ts');
const { pastedShareOf } = await import('./pasted-shares.ts');

it('finds a picture copied from a note in the plugin, as the route it carries, with its share link', () => {
  const src = webAssetUrl('n1', 'pattern.png');
  expect(src).toBe('/api/v1/plugins/moss-next/http/m-api?p=' + encodeURIComponent('/api/docs/n1/assets/pattern.png'));
  const shared = '/api/v1/plugins/moss-next/http/m-api?p=' + encodeURIComponent('/api/docs/n2/assets/a%20b.png?share=tok');
  const html = '<p><img src="' + src + '"><img src="' + location.origin + shared + '"></p>';
  const found = webAssetsInHtml(html);
  expect(found.map(({ noteId, filename, relativePath }) => ({ noteId, filename, relativePath }))).toEqual([
    { noteId: 'n1', filename: 'pattern.png', relativePath: 'assets/pattern.png' },
    { noteId: 'n2', filename: 'a b.png', relativePath: 'assets/a b.png' },
  ]);
  expect(found[1].url).toBe(location.origin + shared);
  expect(pastedShareOf('n2', 'assets/a b.png')).toBe('tok');
});
