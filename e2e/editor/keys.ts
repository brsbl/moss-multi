// The keys that take the caret to the end and the start of its line. On a Mac, End and Home scroll the page and leave
// the caret where it is, so a test there presses Cmd+Right and Cmd+Left, as a person on a Mac would.
const mac = process.platform === 'darwin';

export const LINE_END = mac ? 'Meta+ArrowRight' : 'End';
export const LINE_START = mac ? 'Meta+ArrowLeft' : 'Home';
