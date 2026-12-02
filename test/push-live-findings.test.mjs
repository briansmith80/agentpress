// Three things the second day on the real server showed (2026-11-12), none
// visible between two local sites.
//
// 1. The default themes had been removed from live on purpose. They were
//    still in the local folder, so every design push offered all 393 files
//    back. A design push now sends only the theme the site runs on.
// 2. The whole site was behind the hosting panel's password lock. The server
//    answers 401 before WordPress runs, and the tool asked whether the plugin
//    was installed. It was.
// 3. The push plugin's own zip had been uploaded in the LOCAL wp-admin and the
//    screen left open. WordPress keeps such a zip as a media item until the
//    install ends, and the design push sent it to live as new media.
// 4. The first full copy onto that server after a pull took the local agent
//    connector's own tables and settings up with everything else, and the
//    undo left the tables there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { diffManifests, remoteEndpoint, withoutUnusedThemes, LOCAL_AGENT_OPTIONS, LOCAL_AGENT_TABLES, LOCAL_SITE_SETTINGS, appliedSummary, compareDesign, designDiffLines, missingForPull, PAGE_CACHE_PLUGINS, PLUGIN_FILE, PLUGIN_SLUG } from '../src/push.mjs';

const read = (rel) => readFile(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const KEY = 'a'.repeat(48);

const local = () =>
  new Map([
    ['mu-plugins/sizes.php', { s: 10, h: 'a' }],
    ['themes/index.php', { s: 28, h: 'b' }],
    ['themes/twentytwentyfive/', { s: 0, h: 'dir' }],
    ['themes/twentytwentyfive/style.css', { s: 100, h: 'c' }],
    ['themes/child/', { s: 0, h: 'dir' }],
    ['themes/child/style.css', { s: 50, h: 'd' }],
    ['themes/parent/functions.php', { s: 70, h: 'e' }],
  ]);

test('a design push leaves out themes the site does not run on', () => {
  // Oxygen with themes off: nothing is in use, so no theme folder travels.
  const none = withoutUnusedThemes(local(), []);
  assert.deepEqual([...none.keys()], ['mu-plugins/sizes.php', 'themes/index.php']);

  // A child theme and its parent are both "in use"; the bundled default is not.
  const pair = withoutUnusedThemes(local(), ['child', 'parent']);
  assert.ok(pair.has('themes/child/style.css') && pair.has('themes/child/') && pair.has('themes/parent/functions.php'));
  assert.ok(!pair.has('themes/twentytwentyfive/style.css') && !pair.has('themes/twentytwentyfive/'));

  // Nothing else is touched, and a name that only STARTS like one in use is not let through.
  assert.ok(!withoutUnusedThemes(local(), ['twentytwenty']).has('themes/twentytwentyfive/style.css'));
  assert.ok(pair.has('mu-plugins/sizes.php'));
});

test('the files of an unused theme are not in the plan against a live site without it', () => {
  const live = new Map([['themes/index.php', { s: 28, h: 'b' }]]);
  const plan = diffManifests(withoutUnusedThemes(local(), []), live, 'mirror');
  assert.deepEqual(plan.send, ['mu-plugins/sizes.php']);
});

test('no answer about themes means the list is left as it is', () => {
  // An `info` without the field must not be read as "no theme in use".
  const list = local();
  assert.equal(withoutUnusedThemes(list, undefined), list);
});

test('the plugin reports the themes in use and the design push asks for them', async () => {
  const php = await read(`../src/push/${PLUGIN_SLUG}/${PLUGIN_FILE}`);
  assert.match(php, /'themes_in_use' =>/);
  // Only a name WordPress can find as a folder counts.
  assert.match(php, /is_dir\(get_theme_root\(\$slug\) \. '\/' \. \$slug\)/);
  const js = await read('../src/push.mjs');
  assert.match(js, /withoutUnusedThemes\(withoutLocalOnlyPlugins\(list\), localInfo\.themes_in_use\)/);
  // A full copy is a copy: it must not be filtered.
  assert.doesNotMatch(js.slice(js.indexOf('async function pushFull'), js.indexOf('async function pushDesign')), /withoutUnusedThemes/);
});

test('the file list leaves out the zip WordPress keeps from an unfinished plugin upload', async () => {
  const php = await read(`../src/push/${PLUGIN_SLUG}/${PLUGIN_FILE}`);
  // Found by what WordPress itself marks them with, not by file type: a zip
  // an editor offers for download is media like any other.
  assert.match(php, /c\.meta_key = '_wp_attachment_context' AND c\.meta_value = 'upgrader'/);
  assert.match(php, /\$leftovers = \$root === 'uploads' \? agentpress_push_upgrader_leftovers\(\) : \[\];/);
  assert.match(php, /\$file->isFile\(\) && !isset\(\$leftovers\[\$rel\]\)/);
});

test('a site behind a password lock is named as that, not as a missing plugin', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return new Response('<html><body><h1>401 Unauthorized</h1>Proper authorization is required</body></html>', {
      status: 401,
      headers: { 'content-type': 'text/html', 'www-authenticate': 'Basic realm="Access to the site"' },
    });
  };
  await assert.rejects(remoteEndpoint({ url: 'https://live.example', key: KEY }, { fetchImpl }).run('info'), (err) => {
    assert.match(err.message, /live\.example is behind a password lock/);
    assert.doesNotMatch(err.message, /Is the plugin installed/);
    return true;
  });
  assert.equal(calls, 1, 'a lock is not a lost reply: asking again changes nothing');
});

test('a 401 without the lock header still gets the old message', async () => {
  const fetchImpl = async () => new Response('<html>nope</html>', { status: 401, headers: { 'content-type': 'text/html' } });
  await assert.rejects(remoteEndpoint({ url: 'https://live.example', key: KEY }, { fetchImpl }).run('info'), /not AgentPress Push/);
});

test("the agent connector's tables and settings stay on the site they belong to, both ways", async () => {
  const js = await read('../src/push.mjs');
  const copy = js.slice(js.indexOf('async function copyDatabase'), js.indexOf('async function copyFiles'));
  // One function carries every database copy, push and pull, so naming them
  // here covers both directions. All three steps or the fix has a hole: not
  // read by the sender, refused by the receiver, settings put back at the switch.
  assert.ok(copy.includes("'db_export', { session: sessions.from, own_tables: LOCAL_AGENT_TABLES }"));
  assert.ok(copy.includes("'db_import', { session: sessions.to, own_tables: LOCAL_AGENT_TABLES }"));
  assert.ok(copy.includes("'db_swap', { ...swapArgs, own_option_prefixes: OWN_OPTIONS, session: sessions.to }"));
  // A table the receiver refused still counts, or an honest copy would fail the totals check.
  assert.ok(copy.includes('imported.rows + refusedRows !== exported.rows || imported.tables + refusedTables !== exported.tables'));

  const php = (await read(`../src/push/${PLUGIN_SLUG}/${PLUGIN_FILE}`)).replace(/\r\n/g, '\n');
  const body = (name) => {
    const start = php.indexOf(`function ${name}(`);
    assert.ok(start > 0, `${name} exists`);
    return php.slice(start, php.indexOf('\nfunction ', start + 10));
  };
  assert.ok(body('agentpress_push_op_db_export').includes('!in_array(substr($table, strlen($prefix)), $own, true)'));
  const load = body('agentpress_push_op_db_import');
  const refuse = load.indexOf("$state['skip'] = in_array((string) $record['name'], $own_tables, true);");
  // The refusal comes before the table is created, and its rows are dropped, not loaded into the table before it.
  assert.ok(refuse > 0 && refuse < load.indexOf('$sql = str_replace('), 'refused before CREATE TABLE runs');
  assert.ok(load.indexOf("if ($state['skip'])") > 0 && load.indexOf("if ($state['skip'])") < load.indexOf('$row = [];'), 'rows of a refused table are dropped first');
  const swap = body('agentpress_push_op_db_swap');
  // Read BEFORE the rename (from the tables about to step aside), written after it.
  const kept = swap.indexOf('$install_rows[$row[');
  const rename = swap.indexOf("'RENAME TABLE '");
  const cleared = swap.indexOf('DELETE FROM {$wpdb->options} WHERE option_name LIKE %s');
  const back = swap.indexOf('foreach ($install_rows as $row)');
  assert.ok(kept > 0 && kept < rename, "this site's settings are read before the switch");
  assert.ok(rename < cleared && cleared < back, "the copy's rows go out before this site's come back");
});

test('the agent tables are whole names, so another plugin with the same prefix still travels', () => {
  // `acfw_` is also a WooCommerce coupons plugin's prefix. A pattern would leave a shop's tables behind.
  for (const name of LOCAL_AGENT_TABLES) assert.match(name, /^acfw_(oauth_(clients|codes|tokens)|mcp_events)$/);
  assert.ok(!LOCAL_AGENT_TABLES.includes('acfw_'));
  assert.deepEqual(LOCAL_AGENT_OPTIONS, ['agent_connector_for_wp_']);
});

test('each side keeps its own Oxygen agent access and auto-updates, even where it had none', () => {
  // Adopting a real site (2026-12-02): a pull brought live's "agent access off" and live's
  // auto-updates to the dev site, because a fresh scaffold has no row of its own to put back.
  // As own-option prefixes the copy's rows are removed and only this site's come back.
  assert.deepEqual(LOCAL_SITE_SETTINGS, ['oxygen_agents_and_mcp_', 'auto_update_plugins', 'auto_update_themes']);
  // The plugin only accepts plain names (no LIKE wildcards of the caller's choosing).
  for (const name of LOCAL_SITE_SETTINGS) assert.match(name, /^[A-Za-z0-9_]+$/);
  // Never the licence: a first full push carries it to an empty live site on purpose.
  assert.ok(!LOCAL_SITE_SETTINGS.some((n) => /licen[cs]e|api_keys/.test(n)));
});

test('the receipt counts a match that wrote nothing as untouched', () => {
  // First push after a pull: every item is matched to live's copy by name, nothing written.
  // It said "17 changed" while the preview said the design was the same (field report, 2026-12-02).
  const same = Array.from({ length: 17 }, () => ({ action: 'adopt', changed: [] }));
  assert.equal(appliedSummary({ changes: same }), '0 new, 0 changed, 0 removed, 17 untouched');
  const mixed = [{ action: 'adopt', changed: ['_oxygen_data'] }, { action: 'update', changed: ['post_title'] }, { action: 'same', changed: [] }, { action: 'create' }, { action: 'restore' }, { action: 'bin' }];
  assert.equal(appliedSummary({ changes: mixed }), '2 new, 2 changed, 1 removed, 1 untouched');
  assert.equal(appliedSummary({ changes: same, site: { selectors: 'update', variables: 'same', global_settings: 'update' } }), '0 new, 0 changed, 0 removed, 17 untouched; updated selectors, global settings');
});

test('a design push compares what the fingerprint compares: collections and extra design data', async () => {
  // push status said "differs" while the dry run said "nothing to push": the fingerprint counted
  // selector/variable collections and design keys live had on its own, the apply did not.
  const php = (await read(`../src/push/${PLUGIN_SLUG}/${PLUGIN_FILE}`)).replace(/\r\n/g, '\n');
  const apply = php.slice(php.indexOf('function agentpress_push_op_design_apply'), php.indexOf('function agentpress_push_op_design_undo') > 0 ? php.indexOf('function agentpress_push_op_design_undo') : undefined);
  assert.ok(apply.includes("getOxySelectorsCollections() === ($bundle['selectors']['collections'] ?? null)"));
  assert.ok(apply.includes("getVariablesCollections() === ($bundle['variables']['collections'] ?? null)"));
  assert.ok(apply.includes("!array_key_exists($key, (array) $item['meta']) && metadata_exists('post', $target, $key)"));
  // Removed only on a real run, never in a dry run.
  assert.match(apply, /metadata_exists\('post', \$target, \$key\)\) \{\s*\$changed\[\] = \$key;\s*if \(!\$dry\) \{\s*delete_post_meta/);
  // The fingerprint still covers the same parts (both ends run the same plugin version, so a
  // change to HOW it is computed is safe; a change to WHAT it covers needs a reason).
  const hash = php.slice(php.indexOf('function agentpress_push_design_hash'), php.indexOf('function agentpress_push_ref_regex'));
  assert.ok(hash.includes("return sha1(wp_json_encode([$parts, $bundle['selectors'], $bundle['variables'], $bundle['global_settings'], $front]));"));
});

test('a pull names plugins switched on at live that this site does not have', () => {
  // Adopting a real site (2026-12-02): live ran ACPT, the dev site did not, and it broke after the pull.
  const local = [{ dir: 'oxygen', active: true }, { dir: 'woocommerce', active: false }];
  const live = [
    { dir: 'oxygen', name: 'Oxygen', version: '6.2.3', active: true },
    { dir: 'acpt', name: 'ACPT', version: '2.1.13', active: true },
    { dir: 'woocommerce', name: 'WooCommerce', version: '11.3.1', active: true }, // installed here, the copy switches it on
    { dir: 'old-thing', name: 'Old', version: '1', active: false }, // off at live: nothing breaks
    { dir: 'litespeed-cache', name: 'LiteSpeed Cache', version: '7', active: true }, // the server's, not the site's
    { dir: 'agent-connector-for-wp', name: 'Agent Connector', version: '1', active: true },
    { dir: PLUGIN_SLUG, name: 'AgentPress Push', version: '0.1.12', active: true },
  ];
  assert.deepEqual(missingForPull(local, live), [{ dir: 'acpt', name: 'ACPT', version: '2.1.13' }]);
  assert.deepEqual(missingForPull(undefined, undefined), []);
});

test('the page-cache list matches the plugin', async () => {
  const php = (await read(`../src/push/${PLUGIN_SLUG}/${PLUGIN_FILE}`)).replace(/\r\n/g, '\n');
  const body = php.slice(php.indexOf('function agentpress_push_page_cache_plugins'), php.indexOf('function agentpress_push_purge_page_cache'));
  assert.deepEqual([...body.matchAll(/'([a-z0-9-]+)' =>/g)].map((m) => m[1]), PAGE_CACHE_PLUGINS);
});

test('the fingerprint takes the site address out of the tree before encoding it', async () => {
  // Oxygen stores a media URL slash-escaped (https:\/\/site). Encoded again it is
  // https:\\\/\\\/site, which no URL pair matched, so every page with a library image kept its
  // own host in the fingerprint: push status said "differs" for good while the dry run said
  // "nothing to push" (a real site, 2026-12-02; both ends' exports recomputed: one photo on
  // the home page).
  const php = (await read(`../src/push/${PLUGIN_SLUG}/${PLUGIN_FILE}`)).replace(/\r\n/g, '\n');
  const hash = php.slice(php.indexOf('function agentpress_push_design_hash'), php.indexOf('function agentpress_push_ref_regex'));
  assert.ok(hash.includes("$meta[$key]['tree_json_string'] = strtr(preg_replace_callback(agentpress_push_ref_regex()"));
  assert.ok(hash.includes("}, $value['tree_json_string']), $pairs);"));
  // ...and still on the encoded meta, for the keys that are not a tree.
  assert.ok(hash.includes('$meta = strtr(wp_json_encode($meta), $pairs);'));
});

test('push status names what differs, and tells a template made on live from a real difference', () => {
  // A template made on live by hand has no permanent id, and a push leaves it alone on purpose.
  // With one fingerprint for everything, status said "differs" about it forever and a pull refused.
  const site = { selectors: 's', variables: 'v', global_settings: 'g', front: 'page/home' };
  const item = (key, h, owned = true, title = key) => ({ key, type: `oxygen_${key.split('/')[0]}`, title, owned, h });
  const here = { ...site, items: [item('template/a', '1'), item('header/h', '2'), item('block/new', '3')] };
  const live = { ...site, items: [item('template/a', '1'), item('header/h', 'X'), item('footer/hand', '9', false, 'Hand made'), item('block/old', '8', true, 'Old')] };
  const d = compareDesign(here, live);
  assert.deepEqual(d.changed, [{ kind: 'header', title: 'header/h' }]);
  assert.deepEqual(d.onlyHere, [{ kind: 'block', title: 'block/new' }]);
  assert.deepEqual(d.onlyLive, [{ kind: 'block', title: 'Old' }]);
  assert.deepEqual(d.madeOnLive, [{ kind: 'footer', title: 'Hand made' }]);
  assert.deepEqual(d.site, []);
  assert.deepEqual(designDiffLines(d), [
    '    changed    header    header/h',
    '    only here  block     block/new',
    '    only live  block     Old',
  ]);
  // Only a hand-made template apart: nothing a push or a pull would get wrong.
  const extras = compareDesign({ ...site, items: [item('template/a', '1')] }, { ...site, items: [item('template/a', '1'), item('footer/hand', '9', false)] });
  assert.equal(extras.madeOnLive.length + extras.changed.length + extras.onlyHere.length + extras.onlyLive.length, 1);
  // Two items with the same key are matched as many times as each end has it.
  const dupes = compareDesign({ ...site, items: [item('page/x', '1'), item('page/x', '2')] }, { ...site, items: [item('page/x', '2'), item('page/x', '1')] });
  assert.equal(dupes.changed.length + dupes.onlyHere.length + dupes.onlyLive.length, 0);
  // Site-wide parts and the home page.
  assert.deepEqual(compareDesign({ ...site, items: [] }, { ...site, selectors: 'S2', front: '', items: [] }).site, ['selectors', 'home page']);
});

test('the plugin reports a per-part summary built from the same normalised parts as the hash', async () => {
  const php = (await read(`../src/push/${PLUGIN_SLUG}/${PLUGIN_FILE}`)).replace(/\r\n/g, '\n');
  assert.ok(php.includes("'design_summary' => $design ? agentpress_push_design_summary($design) : null,"));
  const hash = php.slice(php.indexOf('function agentpress_push_design_hash'), php.indexOf('function agentpress_push_design_summary'));
  const summary = php.slice(php.indexOf('function agentpress_push_design_summary'), php.indexOf('function agentpress_push_design_normalised'));
  for (const body of [hash, summary]) assert.ok(body.includes('list($parts, $front) = agentpress_push_design_normalised($bundle);'));
});
