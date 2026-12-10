// What `setup` does about the environment before it sets anything up.
//
// Pure: what was chosen and what is installed in, one step out, so every
// branch is pinned by a test without a Laragon or a stack on the machine.
// engine.js carries the step out (the question, the save, the re-run).
//
//   go       set up the environment this process already resolved
//   save     store `name` in config.json; setup then runs on it
//   ask      both are installed and nothing was chosen: ask once, store it
//   install  our stack is what will run (chosen now or earlier) and it is
//            not installed, or neither is: offer to download it
//
// What is NOT saved, on purpose:
//   - AGENTPRESS_ENV. It is a per-shell override; a variable set for one
//     command must not change what every later command uses. --env= on
//     setup IS saved: running setup with it is choosing.
//   - Laragon when it is the only one there. It is the default already, so
//     every machine that ran setup before this keeps an untouched
//     config.json and the same output.

/**
 * `choice` is ENV_CHOICE (`{ name, source }`); `configEnvironment` is
 * config.json's `environment` as written, or undefined.
 */
export function setupEnvironmentStep({ choice, configEnvironment, laragonInstalled, ownInstalled }) {
  let step;
  if (choice.source === '--env') {
    step = configEnvironment === choice.name ? { kind: 'go' } : { kind: 'save', name: choice.name };
  } else if (choice.source !== 'default') {
    step = { kind: 'go' };
  } else if (laragonInstalled && ownInstalled) {
    return { kind: 'ask' };
  } else if (ownInstalled) {
    return { kind: 'save', name: 'own' };
  } else if (laragonInstalled) {
    return { kind: 'go' };
  } else {
    return { kind: 'install' };
  }
  // Our stack chosen, now or on an earlier run, and not there: offer the
  // install again. Without this a first install that failed half way saved
  // "own", and every later setup took the saved choice and only said "run
  // stack install" (review, 2026-12-10).
  const target = step.kind === 'save' ? step.name : choice.name;
  if (target === 'own' && !ownInstalled) return { kind: 'install' };
  return step;
}
