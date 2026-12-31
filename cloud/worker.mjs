// Runs on GitHub Actions. Posts one waiting video to Instagram at its time, so no computer has to be awake.
// Logs are public: print states only, never a token, a header or a full request.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
// States: waiting -> sending -> published | failed | uncertain. "sending" is saved before the post goes live and is never repeated.
const BRANCH = 'queue', EARLY = 35 * 6e4, LATE = 6 * 36e5, TRIES = 4;

export async function work({ env, fetch, sleep, now, print, items }) {
  const repo = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}`, gh = { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'media-host' }, ig = { authorization: `Bearer ${env.IG_TOKEN}`, 'content-type': 'application/json' };
  const ask = async (url, init) => { const r = await fetch(url, { signal: AbortSignal.timeout(120_000), ...init }); let body = {}; try { body = JSON.parse(await r.text()); } catch { /* an empty answer is judged by its status */ } return { ok: r.ok, status: r.status, body }; };
  const read = async (name) => { const r = await ask(`${repo}/contents/${name}?ref=${BRANCH}`, { headers: gh }); if (r.status === 404) return null; if (!r.ok) throw new Error(`reading ${name}: HTTP ${r.status}`); return { sha: r.body.sha, item: JSON.parse(Buffer.from(r.body.content, 'base64').toString('utf8')) }; };
  // The old version number travels along, so GitHub refuses the write when anyone else changed the item in between.
  const save = async (name, sha, item) => { const r = await ask(`${repo}/contents/${name}`, { method: 'PUT', headers: gh, body: JSON.stringify({ branch: BRANCH, sha, message: `${item.id}: ${item.state}`, content: Buffer.from(JSON.stringify(item, null, 1)).toString('base64') }) }); if (!r.ok) throw new Error(`saving ${item.id}: HTTP ${r.status}`); return r.body.content.sha; };
  const stopped = async () => (await read('paused.json'))?.item.paused === true;

  if (await stopped()) return print('paused');
  // The copy on disk only picks the candidate; its state is read again from GitHub before anything happens.
  const due = items().filter((x) => x.state === 'waiting' && Date.parse(x.at) <= now() + EARLY).sort((a, b) => a.at.localeCompare(b.at))[0]; if (!due) return print('nothing due');
  const name = `items/${due.id}.json`, next = await read(name); if (next?.item.state !== 'waiting') return print(`${due.id}: already handled`);
  const { item } = next; let { sha } = next;
  if (now() - Date.parse(item.at) > LATE) { await save(name, sha, { ...item, state: 'failed', error: 'more than six hours late' }); return print(`${item.id}: too late`); }

  const graph = `https://graph.facebook.com/${item.api}`;
  const prepare = async (cover) => {
    const r = await ask(`${graph}/${env.IG_USER_ID}/media`, { method: 'POST', headers: ig, body: JSON.stringify({ media_type: 'REELS', video_url: item.video, caption: item.caption, ...cover }) }); if (!r.ok || !r.body.id) throw new Error(`container: HTTP ${r.status} ${r.body.error?.message ?? ''}`);
    for (let i = 0; i < 60; i++) { await sleep(8000); const s = await ask(`${graph}/${r.body.id}?fields=status_code`, { headers: ig }); if (s.body.status_code === 'FINISHED') return r.body.id; if (['ERROR', 'EXPIRED'].includes(s.body.status_code)) throw new Error(`processing: ${s.body.status_code}`); }
    throw new Error('processing took too long');
  };
  let box = null;
  try { if (item.cover) try { box = await prepare({ cover_url: item.cover }); } catch (e) { print(`${item.id}: cover not used (${e.message})`); } box ??= await prepare({ thumb_offset: item.offset }); }
  catch (e) { const tries = (item.tries ?? 0) + 1; await save(name, sha, { ...item, tries, state: tries >= TRIES ? 'failed' : 'waiting', error: e.message.slice(0, 300) }); return print(`${item.id}: not ready, try ${tries} (${e.message})`); }

  const wait = Date.parse(item.at) - now(); if (wait > 0) await sleep(wait);
  if (await stopped()) return print('paused');
  sha = await save(name, sha, { ...item, state: 'sending' });
  let r; try { r = await ask(`${graph}/${env.IG_USER_ID}/media_publish`, { method: 'POST', headers: ig, body: JSON.stringify({ creation_id: box }) }); } catch { r = { ok: false, status: 0, body: {} }; }
  if (!r.ok || !r.body.id) { const state = r.status >= 400 && r.status < 500 ? 'failed' : 'uncertain'; await save(name, sha, { ...item, state, error: `publish: HTTP ${r.status} ${r.body.error?.message ?? ''}`.slice(0, 300) }); return print(`${item.id}: ${state}`); }
  let url = null; try { url = (await ask(`${graph}/${r.body.id}?fields=permalink`, { headers: ig })).body.permalink ?? null; } catch { /* live, only the link is unknown */ }
  await save(name, sha, { ...item, state: 'published', post: r.body.id, url, live: new Date(now()).toISOString() }); print(`${item.id}: published`);
  for (const a of item.assets ?? []) try { await ask(`${repo}/releases/assets/${a}`, { method: 'DELETE', headers: gh }); } catch { /* a file left behind does no harm */ }
}
if (process.env.GITHUB_ACTIONS && process.env.IG_TOKEN) await work({ env: process.env, fetch, sleep: (ms) => new Promise((k) => { setTimeout(k, ms); }), now: Date.now, print: console.log, items: () => (existsSync('queue/items') ? readdirSync('queue/items').filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(`queue/items/${f}`, 'utf8'))) : []) });
else if (process.env.GITHUB_ACTIONS) { console.log('no Instagram key in the vault'); process.exitCode = 1; }
