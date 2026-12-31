// The card offering the photos a page that went away left uploading to this note, kept on this device
// (kept-photos.ts): Add them goes on where they were going (kept-resume.ts); Dismiss lets go of the ones it showed.
// Nothing uploads by itself. In the look of the card offering back unsent words (collab/suggest/UnsavedCard.tsx).
import { KEPT_PHOTOS_ATTR } from '@moss-multi/protocol/dom-contract';
import { AlertTriangle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Banner } from '../../../../../packages/ui/src/Banner.tsx';
import { heldSessionOf, subscribeDocOwners } from '../collab/doc-session.ts';
import { NOTICE_ACTION, NOTICE_DISMISS } from '../notice-stack.ts';
import { photos } from './kept-photos.ts';
import { addKept, keptToOffer } from './kept-resume.ts';

export function KeptPhotosCard({ docId }: { docId: string }) {
  const [shown, setShown] = useState({ docId, keys: [] as number[] });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let [live, looking, again, was] = [true, false, false, ''];
    let unsubscribe = () => {};
    let retry: ReturnType<typeof setTimeout> | undefined;
    // One look at a time: a change meanwhile looks once more after it.
    async function look(): Promise<void> {
      if (looking) return void (again = true);
      looking = true;
      do {
        again = false;
        const rows = await keptToOffer(docId).catch(() => null);
        if (live) setShown({ docId, keys: rows?.map((row) => row.key) ?? [] });
        // Not ready yet, or another tab owns them: look again soon.
        clearTimeout(retry);
        if (live && rows === null) retry = setTimeout(look, 1000);
      } while (again && live);
      looking = false;
    }
    // The pane's session says when she can write: only a change in that is worth a look.
    const follow = () => {
      unsubscribe();
      unsubscribe = heldSessionOf(docId)?.subscribe(({ synced, canWrite, writePaused }) => {
        if (was !== (was = [synced, canWrite, writePaused].join())) void look();
      }) ?? (() => {});
      void look();
    };
    follow();
    const stops = [photos.onChange(docId, look), subscribeDocOwners(follow)];
    window.addEventListener('focus', look);
    return () => {
      live = false;
      clearTimeout(retry);
      for (const stop of [unsubscribe, ...stops]) stop();
      window.removeEventListener('focus', look);
    };
  }, [docId]);
  const keys = shown.docId === docId ? shown.keys : [];
  if (keys.length === 0 || busy) return null;
  const act = (run: () => Promise<unknown>) => () => {
    setBusy(true);
    void run().finally(() => setBusy(false));
  };
  return (
    <Banner {...{ [KEPT_PHOTOS_ATTR]: '', role: 'alert' }} icon={<AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0 text-accent-terracotta/80" />} action={
      <>
        <button type="button" className={NOTICE_ACTION} onClick={act(() => addKept(docId))}>Add them</button>
        <button type="button" className={NOTICE_DISMISS} onClick={act(() => photos.dismiss(docId, keys))}>Dismiss</button>
      </>
    }>
      {keys.length === 1 ? '1 photo didn’t finish uploading.' : keys.length + ' photos didn’t finish uploading.'}
    </Banner>
  );
}
