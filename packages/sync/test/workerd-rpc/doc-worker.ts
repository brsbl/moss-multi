// The real DocDO as a Durable Object in workerd, for tests that call it through a stub as the Worker does: every
// argument and answer crosses workerd's own serialization.
export { DocDO } from '../../src/doc-do.ts';

export default { fetch: () => new Response(null, { status: 404 }) };
