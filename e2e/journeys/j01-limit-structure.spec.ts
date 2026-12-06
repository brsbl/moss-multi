// j01-limit-structure (T9.63; a throwaway probe, never merged): the experiment's step 1 with the window's gate, in the
// form that never refuses before the server would (`never`) and in the owner's (`bound`).
import { structureProbe } from '../lib/limit-typing.ts';

structureProbe('never');
structureProbe('bound');
