// `--env=laragon|own`, read BEFORE anything else is imported.
//
// The environment is resolved once, when ./index.mjs is first imported, and
// engine.js imports it long before create() parses argv. A flag read in
// create() would therefore arrive after ENV was already Laragon. So index.js
// calls applyEnvFlag() on the raw argv, which turns the flag into
// AGENTPRESS_ENV, and only then imports the engine. create() checks the flag
// again against what ENV became, for anything that calls it directly.
//
// This module must not import ./index.mjs, or the order above is lost.

/** The value of the last `--env=` in argv, or null when there is none. A bare `--env` is not a value: create() refuses it. */
export function envFlagValue(argv) {
  let value = null;
  for (const a of argv) {
    if (a.startsWith('--env=')) value = a.slice('--env='.length);
  }
  return value;
}

/**
 * Put `--env=` into `env` as AGENTPRESS_ENV, and mark that it came from the
 * flag so a refusal can name what the user actually typed. The flag wins over
 * an AGENTPRESS_ENV already set: it is the more specific of the two.
 */
export function applyEnvFlag(argv, env = process.env) {
  const value = envFlagValue(argv);
  if (value === null) return;
  env.AGENTPRESS_ENV = value;
  env.AGENTPRESS_ENV_FLAG = '1';
}
