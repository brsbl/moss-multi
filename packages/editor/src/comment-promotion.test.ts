// Deleting a root comment that has replies, in a note saved as files (moss's applyCommentDeletion): the oldest reply
// takes the thread over and keeps where it is, the part of a picture and the picture's name (docs/design/comments.md
// §15), so comments.json saves them on it.
// @p:mean-1
import { describe, expect, it } from 'vitest';
import { applyCommentDeletion, type NoteComment } from '@moss/shared/state/note-atoms';

describe('a promoted reply in a file-backed note @p:mean-1', () => {
  it('keeps the part of the picture and its name', () => {
    const area = { x: 0.1, y: 0.2, w: 0.3, h: 0.4, picture: 'p0123456789abcdef' };
    const root = { id: 'root', text: 'This collar.', createdAt: 1, updatedAt: 1, area, pictureLabel: 'Shirt collar' } as NoteComment;
    const reply: NoteComment = { id: 'r1', text: 'The left one?', createdAt: 2, updatedAt: 2, parentId: 'root' };
    const { map } = applyCommentDeletion({ root, r1: reply }, 'root', 'comment');
    expect(map.root).toMatchObject({ text: 'The left one?', area, pictureLabel: 'Shirt collar' });
    expect(map.root).not.toHaveProperty('parentId');
    expect(map).not.toHaveProperty('r1');
  });

  it('a thread with no part gets none', () => {
    const root: NoteComment = { id: 'root', text: 'Words.', createdAt: 1, updatedAt: 1 };
    const reply: NoteComment = { id: 'r1', text: 'Yes.', createdAt: 2, updatedAt: 2, parentId: 'root' };
    const { map } = applyCommentDeletion({ root, r1: reply }, 'root', 'comment');
    expect(map.root).not.toHaveProperty('area');
    expect(map.root).not.toHaveProperty('pictureLabel');
  });
});
