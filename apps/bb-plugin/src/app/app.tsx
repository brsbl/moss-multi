// Moss Next's page in bb: one entry in bb's navigation, whose bar shows only its title. Moss's own header and panels
// are the page; it runs in a frame on bb's own address, served by the plugin's server (server/index.ts). bb's address
// follows the note the frame shows (/plugins/moss-next/notes/d/<id>), so a reload, or another bb tab, reopens that note.
import { definePluginApp, useBbNavigate } from '@get-bb/plugin-sdk/app';
import { useEffect, useRef, useState } from 'react';
import { appPathOf, panelAddressOf } from './address.ts';

const PAGE = '/api/v1/plugins/moss-next/http/m';
const PANEL = 'notes';
/** What the Moss page posts with the app path it shows (packages/protocol bb-plugin.ts PATH_MESSAGE). */
const PATH_MESSAGE = 'moss-next:path';
function MossNextPage({ subPath, experimental_search: search = '' }: { subPath: string; experimental_search?: string }) {
  const navigate = useBbNavigate();
  const frame = useRef<HTMLIFrameElement>(null);
  const wanted = appPathOf(subPath, search);
  // The frame loads once; bb's address changing because the frame reported it must not load it again.
  const shown = useRef(wanted);
  const [src, setSrc] = useState(() => `${PAGE}?p=${encodeURIComponent(wanted)}`);

  useEffect(() => {
    // bb's Back or Forward, or a link into the panel, names another note than the frame shows.
    if (wanted === shown.current) return;
    shown.current = wanted;
    setSrc(`${PAGE}?p=${encodeURIComponent(wanted)}`);
  }, [wanted]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== frame.current?.contentWindow) return;
      const data = event.data as { type?: unknown; path?: unknown } | null;
      if (data?.type !== PATH_MESSAGE) return;
      const address = panelAddressOf(data.path);
      if (!address) return;
      const path = appPathOf(address.subPath, address.search);
      if (path === shown.current) return;
      shown.current = path;
      navigate.toPluginPanel(PANEL, { subPath: address.subPath, replace: true, experimental_search: address.search || undefined });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [navigate]);

  return (
    <iframe
      ref={frame}
      title="Moss Next"
      src={src}
      allow="clipboard-read; clipboard-write; fullscreen"
      style={{ display: 'block', width: '100%', height: '100%', border: 0 }}
    />
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: 'notes', title: 'Moss Next', icon: 'EditFile', path: PANEL, component: MossNextPage });
});
