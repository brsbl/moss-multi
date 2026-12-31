// Substituted for apps/web's kept sends (host/comments/kept-sends.ts) in the editor bundle: the editor's notes are files,
// so a comment sent from it is never kept on the device to be sent again.
const nothing = (): void => undefined;

export const keepSent: (...args: never[]) => void = nothing;
export const settleSent = <T>(_docId: string, _doc: unknown, _id: string, result: T): T => result;
export const resendKept: (...args: never[]) => Promise<void> = async () => undefined;
