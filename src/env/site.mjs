// Which environment a site was made on, and the refusal when a command runs
// it on the other one.
//
// A site stays on the environment that made it (operator's call, 2026-12-04;
// moving one is out of scope). The scaffold writes SITE_ENV into the site's
// .env and `environment` into the registry. Not AGENTPRESS_ENV: that name is
// the tool's own switch, and a .env loaded into a process would flip it.
//
// The mismatch is REFUSED, never followed (operator's call, 2026-12-10).
// Laragon's MySQL and our MariaDB both answer on 127.0.0.1:3306 and a site's
// DB_HOST does not say which, so `destroy` run under the wrong environment
// reaches the other server and can drop a same-named database there. And the
// rule in ./index.mjs holds here too: nothing quietly becomes the other one.
//
// Pure, and imports nothing from ./index.mjs, so tests can drive it.

const LABELS = { laragon: 'Laragon', own: 'the AgentPress stack' };

/**
 * The environment a site belongs to. Its .env first; with no SITE_ENV line,
 * what the registry (or a pending scaffold) recorded for that folder; with
 * neither, Laragon: every site made before this existed is a Laragon site,
 * and none made on our stack was ever released.
 */
export function siteEnvironment(dotenv, recorded = null) {
  const raw = String(dotenv?.SITE_ENV ?? '').trim().toLowerCase();
  return raw || String(recorded ?? '').trim().toLowerCase() || 'laragon';
}

/**
 * A refusal in words, or null when the site and the command agree.
 * `current` is ENV.name; `recorded` is the environment the registry or the
 * pending-scaffold file holds for this folder, or null.
 */
export function siteEnvironmentProblem(dotenv, current, recorded = null) {
  // A line that is THERE and empty is not an old site: something wrote it
  // and lost the value. Guessing Laragon for it is the quiet fall back this
  // module exists to stop (review, 2026-12-10).
  if (dotenv && Object.hasOwn(dotenv, 'SITE_ENV') && !String(dotenv.SITE_ENV).trim()) {
    return `This site's .env has an empty SITE_ENV line, so this tool cannot tell which environment made it. Set it to laragon or own. Nothing was changed.`;
  }
  const marker = String(dotenv?.SITE_ENV ?? '').trim().toLowerCase();
  const kept = String(recorded ?? '').trim().toLowerCase();
  // A .env restored from a copy can lose or change the line; the registry
  // still knows. Two records that disagree are not settled by picking one.
  if (marker && kept && marker !== kept) {
    return `This site's .env says SITE_ENV=${marker}, and this tool's list of sites says ${kept}. Fix the one that is wrong. Nothing was changed.`;
  }
  const site = siteEnvironment(dotenv, recorded);
  if (!Object.hasOwn(LABELS, site)) {
    return `This site is recorded as environment "${site}", which is not one this tool knows (laragon, own). Nothing was changed.`;
  }
  if (site === current) return null;
  return (
    `This site was made on ${LABELS[site]}, and this command is set to ${LABELS[current] ?? current}.\n` +
    `  Both run their database on port 3306, so it could reach the wrong server. Nothing was changed.\n` +
    `  Run it again with --env=${site}.`
  );
}
