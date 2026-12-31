// Writes published yjs 13.6.31 to test/fixtures/yjs-published/yjs.mjs for the keep rule's tests (scripts/yjs-published.mjs).
import { writePublished } from '../../../scripts/yjs-published.mjs';

export default function setup(): void {
  writePublished();
}
