// The per-note step for comments.json and the comment markers in a note's file, run after its body and media under
// the folder's lock. It does nothing yet: the comment sync fills it in.
import type { NoteHookContext } from './service.ts';

export async function noteComments(ctx: NoteHookContext, docId: string, rel: string): Promise<void> {
  void ctx;
  void docId;
  void rel;
}
