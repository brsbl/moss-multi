// The notes panel's Shared section (T9.97; A§11): docs and folders shared with the caller directly, listed apart from
// the active vault's tree and drawn as moss's Pinned section (NotesListPanelContent.tsx @ 762abb777). The vendored
// notes list calls in through the shared-section seam. The section is not a folder: nothing is created in it or
// dropped on it, and its header only opens and closes it.
import { atom, useAtom } from 'jotai';
import { ChevronDown, ChevronRight, Users } from 'lucide-react';
import type { ReactNode } from 'react';
import { getBridge, WORKSPACE } from './bridge/index.ts';

/** Open or closed for the session of the page, never stored, as moss's `pinnedSectionExpandedAtom`. */
export const sharedSectionExpandedAtom = atom(true);

const NOTES_FOLDER_NAME = 'Notes';

/** A root note as moss's notes list holds it. */
interface RootNote {
  id: string;
  title: string;
  updatedAt: number;
  contentType?: string;
  folderPath?: string;
  externalFilePath?: string;
  pinned?: boolean;
  pinnedAt?: number | null;
}

/** A note row as moss's `renderNoteItem` draws it. */
export interface SharedNoteItem {
  id: string;
  title: string;
  updatedAt: number;
  contentType: string;
  folderPath: string;
  externalFilePath?: string;
  pinned?: boolean;
  pinnedAt?: number | null;
}

/**
 * The root notes and top-level folders, split into what was shared with the caller directly and the rest, each list in
 * the order given. Reads the bridge's latest listing at the call and keeps nothing.
 */
export function splitShared<N extends { id: string }, F extends { path: string }>(rootNotes: readonly N[], topLevelFolders: readonly F[]) {
  const workspace = getBridge()?.[WORKSPACE];
  const sharedNote = (note: N) => workspace?.sharedWithYou(note.id) ?? false;
  const sharedFolder = (folder: F) => workspace?.sharedFolderWithYou(folder.path) ?? false;
  return {
    shared: { notes: rootNotes.filter(sharedNote), folders: topLevelFolders.filter(sharedFolder) },
    own: { notes: rootNotes.filter((note) => !sharedNote(note)), folders: topLevelFolders.filter((folder) => !sharedFolder(folder)) },
  };
}

interface SharedSectionProps<F> {
  notes: readonly RootNote[];
  folders: readonly F[];
  renderNoteItem: (note: SharedNoteItem, options?: { draggable?: boolean }) => ReactNode;
  renderFolderTree: (folder: F) => ReactNode;
}

/** The section, or nothing while nothing is shared with the caller. Pinned's markup, class for class. */
export function SharedSection<F>({ notes, folders, renderNoteItem, renderFolderTree }: SharedSectionProps<F>): ReactNode {
  const [expanded, setExpanded] = useAtom(sharedSectionExpandedAtom);
  if (notes.length === 0 && folders.length === 0) return null;
  const count = notes.length + folders.length;
  return (
    <div className="shrink-0 bg-surface-notes-list pb-1" data-sidebar-section="shared">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="group/shared flex items-center gap-sidebar-row-gap px-sidebar-row-x pb-1 text-left"
        aria-expanded={expanded}
        aria-label={`Shared section, ${count} ${count === 1 ? 'item' : 'items'}`}
      >
        <span className="relative flex h-4 w-4 shrink-0 items-center justify-center">
          <Users className="h-3.5 w-3.5 fill-ink-faint/20 text-ink-faint/60 [stroke-width:1.5]" />
          <span className={`absolute -left-3 flex items-center justify-center transition-opacity ${expanded ? 'opacity-0 group-hover/shared:opacity-100' : 'opacity-100'}`}>
            {expanded
              ? <ChevronDown className="h-2.5 w-2.5 text-ink-faint/60" />
              : <ChevronRight className="h-2.5 w-2.5 text-ink-faint/60" />}
          </span>
        </span>

        <span className="text-caption font-book text-ink-faint">
          Shared
        </span>
      </button>

      {expanded && (
        <div className="ml-sidebar-indent flex flex-col gap-sidebar-list-gap pl-2">
          {folders.map((folder) => renderFolderTree(folder))}
          {notes.map((note) => renderNoteItem({
            id: note.id,
            title: note.title,
            updatedAt: note.updatedAt,
            contentType: note.contentType ?? 'empty',
            folderPath: note.folderPath ?? NOTES_FOLDER_NAME,
            externalFilePath: note.externalFilePath,
            pinned: note.pinned,
            pinnedAt: note.pinnedAt ?? null,
          }, { draggable: false }))}
        </div>
      )}
      <div className="mx-sidebar-row-x mt-2 h-px bg-border-subtle/40" />
    </div>
  );
}
