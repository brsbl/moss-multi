// The apps/web host files this package's closure reaches read Vite's import.meta.env (apps/web/src/host/platform),
// guarded for builds without Vite. Vite's own types aren't loaded here, so the fields those files read are named.
interface ImportMeta {
  readonly env: { readonly BASE_URL: string; readonly MOSS_HOST?: string; readonly SSR?: boolean; readonly [key: string]: unknown };
}
