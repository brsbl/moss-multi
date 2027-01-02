// vitest setup for the sync-harness project: workerd globals exist before partyserver evaluates, and every stub a route
// gets with getServerByName serializes what crosses its calls, as workerd does.
import { vi } from 'vitest';
import { overTheCall } from './rpc-boundary.ts';
import { installWorkerdGlobals } from './workerd.ts';

installWorkerdGlobals();

vi.mock('partyserver', async (importOriginal) => {
  const real = await importOriginal<typeof import('partyserver')>();
  return { ...real, getServerByName: async (...args: Parameters<typeof real.getServerByName>) => overTheCall(await real.getServerByName(...args)) };
});
