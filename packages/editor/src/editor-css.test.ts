// The standalone editor loads the pictures' rules the web app loads, so a long press's bar shows there too.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sheet = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe("the editor's stylesheet", () => {
  it("loads the pictures' rules", () => {
    expect(sheet('./editor.css')).toContain("@import '../../../apps/web/src/host/media/pictures.css';");
    expect(sheet('../../../apps/web/src/host/media/pictures.css')).toContain('[data-picture-bar-layer] [data-media-node-header]');
  });
});
