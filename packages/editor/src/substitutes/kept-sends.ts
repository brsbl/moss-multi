// Substituted for apps/web's kept sends (host/comments/kept-sends.ts) in the editor bundle: the editor's notes are files,
// so a comment sent from it is never kept on the device to be sent again.
const nothing = (): void => undefined;

export const keepSent: (docId: string, id: string, body: Record<string, unknown>) => void = nothing;
export const settleSent: (docId: string, id: string, body: Record<string, unknown>, result: { ok: boolean }) => void = nothing;
export const resendKept: (...args: never[]) => Promise<{ ok: boolean }> = async () => ({ ok: true });
