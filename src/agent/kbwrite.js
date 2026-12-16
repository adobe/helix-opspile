/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import git from 'isomorphic-git';
import http from 'isomorphic-git/http/web';
import { memfs } from './memfs.js';
import { checkDiagrams } from '../diagrams.js';
import {
  addLogEntry, asSystemPrompt, checkConcept, checkLayout, dotInfo, ICON_FILES, isDiagram, isEntry,
  isIcon, isProductIcon, renderIndex, RESERVED, splitFrontmatter, stampGenerated, SYSTEM_PROMPT,
} from './okf.js';
import { checkIcon, orgIconBefore, syncOrgIcon } from '../orgicon.js';
import { checkStackTech } from '../stacktech.js';
import {
  AREAS, areaId, areaMovesOf, checkArea, compileAreas, isArea, parseArea,
} from '../areas.js';
import { storeOrgStack } from '../orgstacks.js';
import { indexWrite, isConcept } from '../kbindex.js';
import {
  conceptSignals, monitorProblem, signalPath, signalWrite,
} from '../signalrefs.js';
import { shrinkProblem } from './shrink.js';
import { STACK_PATH } from '../stack.js';
import {
  checkCatalog, compileCatalog, inCatalog, movesOf, storeCatalog, withMovedFrom,
} from '../catalog.js';

/**
 * Writes to a knowledge base: clone it into memory, apply the agent's changes, rewrite the
 * `index.md` of every directory it touched and add a `log.md` entry, commit, push. Several
 * agents write the same team knowledge base, so a rejected push is retried from a fresh
 * clone; a change that names the `base` it was written from fails instead of overwriting a
 * file somebody changed in between.
 */

const DIR = '/kb';
const BRANCH = 'main';
const ATTEMPTS = 3;
export const AGENT_AUTHOR = { name: 'opspile agent', email: 'agent@opspile.invalid' };
export const MAX_CHANGES = 20;
const MAX_SYSTEM_PROMPT = 16 * 1024;

const enc = new TextEncoder();

/**
 * `org`, `team` or `person` (an individual channel's end user's, src/individual.js): the kind of
 * knowledge base an Artifacts repo is, or null.
 */
export const kindOf = (artifact) => (/^kb-(org|team|person)-/.exec(String(artifact)) || [])[1] || null;

/**
 * Whether `path` names a file of a knowledge base as it is: relative, with no empty, `.` or `..`
 * segment and no backslash. Anything else could name another file than the one checked
 * (`./systemprompt.md` is `systemprompt.md`), so every change is refused that is not.
 */
export const isCanonicalPath = (path) => {
  const p = String(path ?? '');
  return Boolean(p) && !p.includes('\\') && p.split('/').every((s) => s && s !== '.' && s !== '..');
};

/**
 * Who may change file `path` of a knowledge base: `manager` (the admin team and the team's
 * managers: its agent instructions, `systemprompt.md`, and its Clef areas, `areas/`), or
 * `member` (everyone on its team, src/kbaccess.js `mayWrite`) for every other file.
 */
export const pathOwner = (path) => (path === SYSTEM_PROMPT || String(path).startsWith(`${AREAS}/`)
  ? 'manager' : 'member');

/**
 * A topic review's write, as it is (src/topicreviews.js; docs/STATE-MACHINES.md, "Topic review"):
 * the knowledge-base agent's session that reviews a draft the cron wrote may write draft topics
 * under `areas/` of a team's knowledge base and nothing else. Every file a topic's (an area's is
 * people's), and every file it writes a draft (`status: draft`) with no `confirmed`. That each
 * file is a draft of the inbox's still is checked in the clone (`reviewProblem`), at every
 * attempt. An error message, or null.
 */
export function checkReview(changes, kind) {
  if (kind !== 'team') {
    return 'a topic review writes the draft topics of a team\'s knowledge base only';
  }
  for (const c of changes) {
    const id = areaId(c.path);
    if (!id || !id.includes('/')) {
      return `${c.path}: a topic review writes draft topics under ${AREAS}/<area>/ only, never an area or anything else. Nothing was written.`;
    }
    if (!c.delete) {
      const now = parseArea(c.path, String(c.content ?? ''));
      if (now && (now.status !== 'draft' || now.confirmed)) {
        return `${c.path}: a topic review leaves a draft a draft: keep \`status: draft\`, and no \`confirmed\`. A person confirms it, by following it. Nothing was written.`;
      }
    }
  }
  return null;
}

/**
 * Checks a change set before anything is cloned; returns an error message or null. Only
 * `staff` writes (the admin team, in the knowledge-base editor) may touch `systemprompt.md`.
 * The agents' concepts (not `staff`) of a knowledge base of `kind` go where their type goes
 * (`checkLayout`); people file as they like. The pictures are a customer's icon (`ICON_FILES`,
 * kb-org only) and the products' icons beside the catalog (`PRODUCT_ICON`, kb-team only), their
 * `bytes` the picture their names say (src/orgicon.js `checkIcon`); they are deleted as any file.
 * `review`: a topic review's write (`checkReview`), the one agent write under `areas/`.
 */
export function checkChanges(changes, { staff = false, kind = null, review = null } = {}) {
  if (!Array.isArray(changes) || !changes.length) {
    return 'give at least one change';
  }
  if (changes.length > MAX_CHANGES) {
    return `at most ${MAX_CHANGES} files per write`;
  }
  const reviewed = review ? checkReview(changes, kind) : null;
  if (reviewed) {
    return reviewed;
  }
  const seen = new Set();
  for (const c of changes) {
    if (!isCanonicalPath(c.path)) {
      return `${c.path || '(no path)'}: give the file's path as it is, without ./, ../ or //`;
    }
    if (seen.has(c.path)) {
      return `${c.path} appears twice`;
    }
    seen.add(c.path);
    if (isIcon(c.path) || isProductIcon(c.path)) {
      const own = isIcon(c.path) ? kind === 'org' : kind === 'team';
      const whose = isIcon(c.path) ? 'only a customer\'s knowledge base has an icon'
        : 'only a team\'s knowledge base has a catalog, and its products\' icons';
      const why = own || c.delete ? null : whose;
      if (why || (!c.delete && checkIcon(c.path, c.bytes))) {
        return `${c.path}: ${why || checkIcon(c.path, c.bytes)}`;
      }
      // eslint-disable-next-line no-continue
      continue;
    }
    if (c.bytes !== undefined) {
      return `${c.path}: a knowledge base's files are text; its pictures are the customer's icon (${Object.values(ICON_FILES).join(', ')}) and a team's products' icons (products/<id>.png beside products/<id>.md)`;
    }
    if (c.path === SYSTEM_PROMPT) {
      if (!staff) {
        return `${SYSTEM_PROMPT} is maintained by the admin team; you cannot change it`;
      }
      if (!c.delete && String(c.content ?? '').length > MAX_SYSTEM_PROMPT) {
        return `${SYSTEM_PROMPT} is at most ${MAX_SYSTEM_PROMPT / 1024} KB: it goes into every request`;
      }
      // eslint-disable-next-line no-continue
      continue;
    }
    // An area is a Clef question in every label: people author them (src/areas.js), not agents;
    // a topic review writes the inbox's drafts (checkReview).
    if (!staff && !review && String(c.path).startsWith(`${AREAS}/`)) {
      return `${c.path}: areas are kept by the admin team and team managers, on the Topics page`;
    }
    if (c.delete) {
      if (RESERVED.has(String(c.path).split('/').pop())) {
        return `${c.path} is maintained automatically`;
      }
    } else {
      const why = checkConcept(c.path, String(c.content ?? ''))
        // What is under products/ of a team's is what Clef asks: people are held to it too.
        || (kind === 'team' ? checkCatalog(c.path, String(c.content ?? '')) : null)
        || (kind === 'team' ? checkArea(c.path, String(c.content ?? '')) : null)
        || conceptSignals(kind, c.path, String(c.content ?? '')).error
        || (!staff && kind ? checkLayout(c.path, String(c.content ?? ''), kind) : null);
      if (why) {
        return `${c.path}: ${why}`;
      }
    }
  }
  return null;
}

async function exists(fs, path) {
  try {
    await fs.promises.stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * What a topic review's write (`changes`, with their moves kept) may do in the clone in `fs`, and
 * what it does: each file it changes or deletes is there, read (`base`), and a draft whose
 * `generated.by` is `stamp` (the inbox's: a confirmed, dismissed or retired topic, or a person's
 * draft, is refused), and it creates a file only in a move or a merge, as many as it deletes.
 * `{ problem }`, or `{ files: [{ path, was, now }] }`, each `was` and `now` `{ name, what, moved }`
 * or null (none, deleted). Run in the clone each attempt, after a rejected push too, so that a
 * confirmation that landed after the agent read the file is refused.
 */
async function reviewProblem(fs, changes, { stamp }) {
  const files = [];
  let created = 0;
  let deleted = 0;
  for (const c of changes) {
    const abs = `${DIR}/${c.path}`;
    // eslint-disable-next-line no-await-in-loop
    const text = await exists(fs, abs) ? await fs.promises.readFile(abs, 'utf8') : null;
    const was = text === null ? null : parseArea(c.path, text);
    if (text === null) {
      created += c.delete ? 0 : 1;
    } else if (c.base === undefined || c.base === null) {
      return { problem: `${c.path}: give \`base\`, the hash you read it at: a review changes the draft it read, or nothing. Nothing was written.` };
    } else if (!was || was.status !== 'draft' || was.by !== stamp) {
      const what = was && was.status !== 'draft' ? `${was.status} now` : 'no draft of the inbox\'s';
      return { problem: `${c.path} is ${what}: a review changes the inbox's drafts only. Nothing was written.` };
    }
    deleted += c.delete && text !== null ? 1 : 0;
    const now = c.delete ? null : parseArea(c.path, String(c.content ?? ''));
    const fields = (x) => (x ? { name: x.name, what: x.what, moved: x.moved } : null);
    files.push({ path: areaId(c.path), was: fields(was), now: fields(now) });
  }
  if (created > deleted) {
    return { problem: 'a review creates a draft only where it moves one, or merges two: delete the draft it replaces in the same write. Nothing was written.' };
  }
  return { files };
}

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** `index.md` for `dir` and each of its ancestors, from what is now in the work tree. */
async function rewriteIndexes(fs, dirs) {
  const all = new Set();
  for (const d of dirs) {
    let cur = d;
    for (;;) {
      all.add(cur);
      if (!cur) {
        break;
      }
      cur = dirOf(cur);
    }
  }
  // Deepest first, so a directory left empty is gone before its parent is listed.
  for (const d of [...all].sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a))) {
    const abs = d ? `${DIR}/${d}` : DIR;
    // eslint-disable-next-line no-await-in-loop
    if (!await exists(fs, abs)) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const entries = [];
    // eslint-disable-next-line no-await-in-loop
    for (const name of await fs.promises.readdir(abs)) {
      if (name === '.git' || RESERVED.has(name)) {
        // eslint-disable-next-line no-continue
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const st = await fs.promises.stat(`${abs}/${name}`);
      if (st.isDirectory()) {
        const count = fs.files(`${abs}/${name}`).filter((f) => (f.endsWith('.md') || isDiagram(f)) && !RESERVED.has(f.split('/').pop())).length;
        if (count) {
          entries.push({ name, dir: true, count });
        }
      } else if (isDiagram(name)) {
        // eslint-disable-next-line no-await-in-loop
        entries.push({ name, dot: dotInfo(name, await fs.promises.readFile(`${abs}/${name}`, 'utf8')) });
      } else if (name.endsWith('.md')) {
        // eslint-disable-next-line no-await-in-loop
        const fm = splitFrontmatter(await fs.promises.readFile(`${abs}/${name}`, 'utf8'));
        entries.push({ name, yaml: fm ? fm.yaml : '' });
      }
    }
    if (!entries.length && d) {
      // Nothing left here: drop the index, and the directory with it.
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.unlink(`${abs}/index.md`).catch(() => {});
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.rmdir(abs).catch(() => {});
      // eslint-disable-next-line no-continue
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    await fs.promises.writeFile(`${abs}/index.md`, renderIndex(d, entries, { root: !d }));
  }
}

/**
 * Applies `changes` to the clone in `fs`. Returns an error message for a change whose
 * `base` no longer matches, or null. With `guard` (an agent's write), also for a change that
 * replaces a file with much less of it and does not say `shorten` (src/agent/shrink.js).
 */
async function apply(fs, changes, { by, at, guard = false }) {
  for (const c of changes) {
    const abs = `${DIR}/${c.path}`;
    // eslint-disable-next-line no-await-in-loop
    const present = await exists(fs, abs);
    if (c.create && present) {
      return `${c.path} already exists; open it and edit it instead`;
    }
    if (c.base !== undefined && c.base !== null) {
      const current = present
        // eslint-disable-next-line no-await-in-loop
        ? (await git.hashBlob({ object: await fs.promises.readFile(abs) })).oid
        : null;
      if (current !== c.base) {
        return `${c.path} changed since you read it (now ${current ? current.slice(0, 12) : 'deleted'}); read it again and redo your change`;
      }
    }
    if (c.delete) {
      if (!present) {
        return `${c.path} does not exist`;
      }
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.unlink(abs);
    } else {
      // eslint-disable-next-line no-await-in-loop
      await fs.mkdirp(dirOf(abs));
      if (c.bytes instanceof Uint8Array) {
        // An icon (checkChanges): its bytes as they are, with nothing to stamp.
        // eslint-disable-next-line no-await-in-loop
        await fs.promises.writeFile(abs, c.bytes);
        // eslint-disable-next-line no-continue
        continue;
      }
      const content = c.path === SYSTEM_PROMPT ? asSystemPrompt(c.content) : String(c.content);
      // Against the file as it is: with a `base`, the version it was written from.
      const lost = guard && present && !c.shorten
        // eslint-disable-next-line no-await-in-loop
        ? shrinkProblem(c.path, await fs.promises.readFile(abs, 'utf8'), content) : null;
      if (lost) {
        return lost;
      }
      // A diagram has no frontmatter to stamp: its commit says who wrote it and when.
      const text = isDiagram(c.path) ? content : stampGenerated(content, by, at);
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.writeFile(abs, enc.encode(text));
    }
  }
  return null;
}

/** Stages every change in the work tree, deletions included. */
async function stageAll(fs) {
  const matrix = await git.statusMatrix({ fs, dir: DIR });
  let changed = 0;
  for (const [filepath, head, workdir] of matrix) {
    if (workdir === 0 && head === 1) {
      // eslint-disable-next-line no-await-in-loop
      await git.remove({ fs, dir: DIR, filepath });
      changed += 1;
    } else if (workdir === 2) {
      // eslint-disable-next-line no-await-in-loop
      await git.add({ fs, dir: DIR, filepath });
      changed += 1;
    }
  }
  return changed;
}

/**
 * `changes` with what a move of a catalog file (src/catalog.js) or of an area or a topic
 * (src/areas.js) keeps: a file the write deletes and one it creates in its place, the new one
 * listing the old one's ids in `moved_from`.
 */
async function keepMoves(fs, changes) {
  const read = {
    old: (path) => fs.promises.readFile(`${DIR}/${path}`, 'utf8').catch(() => ''),
    present: (path) => exists(fs, `${DIR}/${path}`),
  };
  const pairs = [...await movesOf(changes, read), ...await areaMovesOf(changes, read)];
  if (!pairs.length) {
    return changes;
  }
  return changes.map((c) => {
    const pair = pairs.find((x) => x.to === c.path);
    return pair ? { ...c, content: withMovedFrom(String(c.content ?? ''), pair.ids) } : c;
  });
}

/**
 * Commits `changes` to the clone in `fs` (already cloned or initialised at `DIR`). Exported
 * for tests, which run it without a remote. `catalog`: a team's knowledge base, whose moved
 * catalog files keep their ids. `guard`: refuse a change that drops much of its file unsaid.
 * `review`: a topic review's write (`{ stamp }`, reviewProblem), its files stamped `stamp` as
 * they were, whose `review` (`files`) it answers with.
 */
export async function commitChanges(fs, changes, {
  message, by, at, logEntry, author = AGENT_AUTHOR, catalog = false, guard = false, review = null,
}) {
  const kept = catalog ? await keepMoves(fs, changes) : changes;
  const checked = review ? await reviewProblem(fs, kept, review) : null;
  if (checked && checked.problem) {
    return { conflict: checked.problem };
  }
  const conflict = await apply(fs, kept, {
    by: review ? review.stamp : by, at, guard,
  });
  if (conflict) {
    return { conflict };
  }
  await rewriteIndexes(fs, new Set(changes.map((c) => dirOf(c.path))));
  const log = `${DIR}/log.md`;
  const existing = await exists(fs, log) ? await fs.promises.readFile(log, 'utf8') : '';
  await fs.promises.writeFile(log, addLogEntry(existing, at.slice(0, 10), logEntry));
  if (!await stageAll(fs)) {
    return { unchanged: true };
  }
  const commit = await git.commit({
    fs,
    dir: DIR,
    message,
    author: {
      name: author.name, email: author.email, timestamp: Math.floor(Date.parse(at) / 1000),
    },
  });
  return checked ? { commit, review: checked.files } : { commit };
}

/** A fresh clone of the repo's main branch in memory, or an empty repo when it has none. */
async function cloneOrInit(url, headers, empty) {
  const fs = memfs();
  await fs.mkdirp(DIR);
  if (empty) {
    await git.init({ fs, dir: DIR, defaultBranch: BRANCH });
    await git.addRemote({
      fs, dir: DIR, remote: 'origin', url,
    });
  } else {
    await git.clone({
      fs, http, dir: DIR, url, ref: BRANCH, singleBranch: true, depth: 1, headers,
    });
  }
  return fs;
}

/**
 * Records how many entries the knowledge base has now (`knowledge_bases.entries`), from the
 * work tree that was pushed. The editor's list ranks by it; a failure leaves the last count.
 */
async function countEntries(env, artifact, fs) {
  if (!env.DB) {
    return;
  }
  const n = fs.files(DIR).filter((f) => !f.startsWith('.git/') && isEntry(f)).length;
  await env.DB.prepare('UPDATE knowledge_bases SET entries = ? WHERE repo = ?').bind(n, artifact).run()
    .catch((e) => console.error(JSON.stringify({
      route: 'kb', action: 'count', artifact, error: e.message,
    })));
}

/**
 * Compiles the catalog of a team's knowledge base from the work tree that was pushed
 * (src/catalog.js): its products/ files into tech_stack, and their icons, and its areas/ tree
 * (src/areas.js). A failure leaves the
 * rows as they were, and the cron compiles it again (its commit is not recorded).
 */
export async function compileTree(env, artifact, fs, commit) {
  if (!env.DB) {
    return null;
  }
  try {
    const tracked = fs.files(DIR).filter((f) => !f.startsWith('.git/'));
    const paths = tracked.filter((f) => inCatalog(f) || isArea(f));
    const files = await Promise.all(paths.map(async (path) => ({
      path, text: await fs.promises.readFile(`${DIR}/${path}`, 'utf8'),
    })));
    // The products' icons (src/techicon.js), by their blob hashes.
    const icons = await Promise.all(tracked.filter(isProductIcon).map(async (path) => ({
      path, hash: (await git.hashBlob({ object: await fs.promises.readFile(`${DIR}/${path}`) })).oid,
    })));
    const team = artifact.replace(/^kb-team-/, '');
    return await storeCatalog(env, { team, repo: artifact, commit }, {
      ...compileCatalog(files.filter((f) => inCatalog(f.path)), icons),
      areas: compileAreas(files.filter((f) => isArea(f.path))),
    });
  } catch (e) {
    console.error(JSON.stringify({
      route: 'kb', action: 'catalog', artifact, error: e.message,
    }));
    return null;
  }
}

/**
 * The search's rows of the concepts a pushed write changed (src/kbindex.js), from the work
 * tree: what is there now, with its blob hash, or that it was deleted.
 */
async function indexChanged(env, artifact, fs, changes) {
  const files = await Promise.all(changes.filter((c) => isConcept(c.path)).map(async (c) => {
    const bytes = await fs.promises.readFile(`${DIR}/${c.path}`).catch(() => null);
    if (!bytes) {
      return { path: c.path, deleted: true };
    }
    return {
      path: c.path,
      hash: (await git.hashBlob({ object: bytes })).oid,
      text: await fs.promises.readFile(`${DIR}/${c.path}`, 'utf8'),
    };
  }));
  await Promise.all([
    indexWrite(env, artifact, files),
    signalWrite(env, artifact, changes).catch((e) => console.error(JSON.stringify({
      route: 'kb', action: 'signalRefs', artifact, error: e.message,
    }))),
  ]);
}

const rejected = (e) => /PushRejected|not a simple fast-forward|non-fast-forward|fetch first|failed to update ref/i
  .test(`${e && e.code} ${e && e.message}`);

/**
 * `orgs.icon` with the customer's icon file after a write of it pushed (src/orgicon.js
 * `syncOrgIcon`; `before`, `orgIconBefore`'s). A failure is logged: the file is written, and its
 * next write keeps the icon again.
 */
async function storeIcon(env, artifact, before, at) {
  try {
    await syncOrgIcon(env, artifact, before, at);
  } catch (e) {
    console.error(JSON.stringify({
      route: 'kb', action: 'icon', artifact, error: e.message,
    }));
  }
}

/**
 * Writes `changes` (`{ path, content }`, `{ path, delete: true }`, each with an optional
 * `base` blob hash) to the Artifacts repo `artifact`. `by` is the OKF actor stamped into
 * `generated`, `author` the commit author (default: the agent), and `staff` allows changes
 * to `systemprompt.md`. `guard` (an agent's kb_write) refuses a change that replaces a file
 * with much less of it, its end or half of it gone, unless the change says `shorten`: people in
 * the editor, and the code's own writes, write what they mean. `review` (`{ stamp }`): a topic
 * review's write, of draft topics only (checkReview, reviewProblem), answered with what it
 * changed (`review`).
 *
 * @returns {Promise<{ commit?: string, conflict?: string, unchanged?: boolean, files?: string[] }>}
 */
export async function writeKnowledge(env, artifact, changes, {
  message, by, at = new Date().toISOString(), logEntry, author, staff = false, guard = false,
  review = null, monitorActor = null,
}) {
  const invalid = checkChanges(changes, { staff, kind: kindOf(artifact), review })
    || await checkDiagrams(env, changes);
  if (invalid) {
    return { error: invalid };
  }
  // A customer's stack drawing names its technologies as the catalog does (src/stacktech.js).
  let filled = [];
  if (kindOf(artifact) === 'org') {
    const fixed = await checkStackTech(env, changes, { staff });
    if (fixed.error) {
      return { error: fixed.error };
    }
    ({ filled } = fixed);
    // eslint-disable-next-line no-param-reassign
    changes = fixed.changes;
  }
  // A write of the customer's icon: its org's icon before it, which the write may replace.
  const icon = kindOf(artifact) === 'org' && changes.some((c) => isIcon(c.path))
    ? await orgIconBefore(env, artifact) : null;
  const repo = await env.ARTIFACTS.get(artifact);
  try {
    const { remote } = await repo.info();
    const { plaintext } = await repo.createToken('write', 900);
    const headers = { authorization: `Bearer ${plaintext}` };
    for (let attempt = 1; ; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const empty = !(await repo.log({ limit: 1 })).length;
      // eslint-disable-next-line no-await-in-loop
      const fs = await cloneOrInit(remote, headers, empty);
      const candidates = changes.filter((c) => signalPath(c.path));
      // Compare actual bytes on both sides of the commit (including generated metadata and
      // moves), before every push attempt. No caller-supplied before image or agent identity.
      const read = async ({ path }) => {
        try {
          return await fs.promises.readFile(`${DIR}/${path}`, 'utf8');
        } catch (e) {
          if (e.code !== 'ENOENT') {
            throw e;
          }
          return '';
        }
      };
      // eslint-disable-next-line no-await-in-loop
      const before = await Promise.all(candidates.map(read));
      // eslint-disable-next-line no-await-in-loop
      const result = await commitChanges(fs, changes, {
        message, by, at, logEntry, author, catalog: kindOf(artifact) === 'team', guard, review,
      });
      if (!result.commit) {
        return result;
      }
      // eslint-disable-next-line no-await-in-loop
      const after = await Promise.all(candidates.map(read));
      // eslint-disable-next-line no-await-in-loop
      const denied = await monitorProblem(env, artifact, candidates, before, after, monitorActor);
      if (denied) {
        return { error: denied, status: 403 };
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        const pushed = await git.push({
          fs, http, dir: DIR, url: remote, ref: BRANCH, remoteRef: BRANCH, headers,
        });
        if (pushed && pushed.ok === false) {
          throw new Error(`push failed: ${pushed.error || 'rejected'}`);
        }
        // eslint-disable-next-line no-await-in-loop
        await countEntries(env, artifact, fs);
        // eslint-disable-next-line no-await-in-loop
        await indexChanged(env, artifact, fs, changes).catch((e) => console.error(JSON.stringify({
          route: 'kb', action: 'search', artifact, error: e.message,
        })));
        if (kindOf(artifact) === 'org' && changes.some((c) => c.path === STACK_PATH)) {
          // The customer's stack as the inbox's list shows it (src/orgstacks.js).
          // eslint-disable-next-line no-await-in-loop
          const text = await fs.promises.readFile(`${DIR}/${STACK_PATH}`, 'utf8').catch(() => null);
          // eslint-disable-next-line no-await-in-loop
          const org = artifact.replace(/^kb-org-/, '');
          // eslint-disable-next-line no-await-in-loop
          await storeOrgStack(env, org, text).catch(async (e) => {
            console.error(JSON.stringify({
              route: 'kb', action: 'stack', artifact, error: e.message,
            }));
            // Kept stale no longer: with no row, the cron reads the file again.
            await env.DB.prepare('DELETE FROM org_stacks WHERE org = ?').bind(org).run()
              .catch((d) => console.error(JSON.stringify({
                route: 'kb', action: 'stack', artifact, error: `row kept: ${d.message}`,
              })));
          });
        }
        if (kindOf(artifact) === 'team'
          && changes.some((c) => inCatalog(c.path) || isArea(c.path) || isProductIcon(c.path))) {
          // eslint-disable-next-line no-await-in-loop
          await compileTree(env, artifact, fs, result.commit);
        }
        if (icon) {
          // The customer's icon as the inbox shows it (src/orgicon.js): the file's, or none.
          // eslint-disable-next-line no-await-in-loop
          await storeIcon(env, artifact, icon, at);
        }
        const files = changes.map((c) => c.path);
        return {
          commit: result.commit,
          files,
          ...(filled.length ? { filled } : {}),
          ...(result.review ? { review: result.review } : {}),
        };
      } catch (e) {
        if (!rejected(e) || attempt >= ATTEMPTS) {
          throw e;
        }
        // Somebody else pushed first: start over from their commit.
      }
    }
  } finally {
    if (repo[Symbol.dispose]) {
      repo[Symbol.dispose]();
    }
  }
}
