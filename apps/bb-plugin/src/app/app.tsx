// Moss Next's page in bb: one entry in bb's navigation, whose bar shows only its title. Moss's own header and panels
// are the page; it runs in a frame on bb's own address, served by the plugin's server (server/index.ts).
import { definePluginApp } from '@get-bb/plugin-sdk/app';

const PAGE = '/api/v1/plugins/moss-next/http/m';

/** A deep link (/plugins/moss-next/notes/d/<id>) opens that note. */
function appPath(subPath: string): string {
  const path = '/' + subPath.split('/').filter(Boolean).map((segment) => encodeURIComponent(decodeURIComponent(segment))).join('/');
  return /^\/(?:d|f)\/[^/]+$/.test(path) ? path : '/';
}

function MossNextPage({ subPath }: { subPath: string }) {
  return (
    <iframe
      title="Moss Next"
      src={`${PAGE}?p=${encodeURIComponent(appPath(subPath))}`}
      allow="clipboard-read; clipboard-write; fullscreen"
      style={{ display: 'block', width: '100%', height: '100%', border: 0 }}
    />
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: 'notes', title: 'Moss Next', icon: 'EditFile', path: 'notes', component: MossNextPage });
});
