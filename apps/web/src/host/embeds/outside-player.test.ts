// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { tappedVideo } from './outside-player.ts';

function block(playing: boolean): HTMLElement {
  const node = document.createElement('div');
  node.setAttribute('data-video-node-kind', 'youtube');
  node.innerHTML = `<div><img src="https://img.youtube.com/vi/dQw4w9WgXcQ/maxresdefault.jpg">${playing ? '' : '<div data-video-play-overlay="true"></div>'}</div><button>Delete</button>`;
  return node;
}

it('opens the video a tap on its preview would play, and leaves the block\'s own controls and a playing block alone', () => {
  const idle = block(false);
  expect(tappedVideo(idle.querySelector('img'))).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  expect(tappedVideo(idle.querySelector('button'))).toBeNull();
  expect(tappedVideo(idle)).toBeNull();
  expect(tappedVideo(block(true).querySelector('img'))).toBeNull();
  const local = block(false);
  local.setAttribute('data-video-node-kind', 'local');
  expect(tappedVideo(local.querySelector('img'))).toBeNull();
});
