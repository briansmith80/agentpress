// The environment: the local web server stack a site runs on.
//
// This is the one seam between "scaffold a WordPress site" and "whose Apache,
// MySQL and PHP is it". Until this existed Laragon was named in 16 files, so
// nothing else could host a site. Today there is exactly one environment,
// Laragon, and this module only hands it out; the point is that every other
// module asks ENV for a path or a binary and never builds one from Laragon's
// folder layout itself.
//
// Resolved once, at import, like the path constants it replaces: `doctor` and
// the tests force a missing install with AGENTPRESS_LARAGON_ROOT=C:/nope in
// the environment of a fresh process, and that keeps working unchanged.
//
// A second environment adds a module beside laragon.mjs that returns the same
// shape, and the choice between them is made here and nowhere else.
import { laragonEnvironment } from './laragon.mjs';

export const ENV = laragonEnvironment();
