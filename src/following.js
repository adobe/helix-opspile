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

/*
 * Following and muting, as one (docs/ARCHITECTURE.md, "Following"). Each is who, what and what
 * of: you, or a team you may act for (one you manage; any for the admin team); to follow, or to
 * mute (your own only); a product (`tech`), a topic (`area`), a customer (`org`), a person
 * (`person`), a person known by their platform account only (`account`: a customer's people,
 * none of D1) or a thread (`thread`, kept in your personal view). A team follows products, topics
 * and customers, never a person or a thread; only a customer is muted. You follow a thread only
 * where you may work it already: following is what puts it in your personal view, not what lets
 * you see it. GET /api/follows answers `followState`, PUT /api/follows takes `changeFollow`, and
 * every page's Follow button (ui/follow.js) draws from the one and sends the other.
 *
 * Following a customer and muting it are one or the other: following it lifts your mute, and
 * muting it ends your follow. A mute lifts itself once you act on the customer: you post in one
 * of its threads (src/standing.js `mutedOrgs`).
 */

import {
  areasOfTeams, followsOfTeams, personFollows, personFollowsBy, setPersonFollow,
  setPersonFollowBy, setTeamFollow, setTeamFollowBy,
} from './follows.js';
import { personNotes } from './followcounts.js';
import { loadRules } from './lookup.js';
import { NAME } from './personsql.js';
import { isAdmin, managedTeams, managesTeam } from './roles.js';
import { followedOrg } from './rules.js';
import { isHolding } from './shares.js';
import { mutedOf, setMark } from './standing.js';
import { confirmTopic } from './topicconfirm.js';

/** What may be followed, by kind. */
export const KINDS = ['tech', 'area', 'org', 'person', 'account', 'thread'];
/** What a team follows. */
export const TEAM_KINDS = ['tech', 'area', 'org'];
/** What a person mutes. */
export const MUTE_KINDS = ['org'];

const NOUN = {
  tech: 'product', area: 'topic', org: 'customer', person: 'person', account: 'person', thread: 'thread',
};

/** The rows of `sql` (`?1` a JSON list of ids) as a Map of `id` to `name`, or none for no ids. */
async function namesOf(env, sql, ids) {
  if (!ids.length) {
    return new Map();
  }
  const { results } = await env.DB.prepare(sql).bind(JSON.stringify(ids)).all();
  const out = new Map();
  for (const r of results || []) {
    if (!out.has(String(r.id)) && r.name) {
      out.set(String(r.id), r.name);
    }
  }
  return out;
}

/**
 * The names of the accounts of `keys` (identity keys) as a Map of identity key to
 * name: each account by its key (the index), not by a scan of every one.
 */
async function accountNames(env, keys) {
  if (!keys.length) {
    return new Map();
  }
  const parts = keys.map((k) => {
    const [source, tenant, ...rest] = String(k).split(':');
    return [source, tenant, rest.join(':')];
  });
  const { results } = await env.DB.prepare(`SELECT i.source || ':' || i.tenant || ':' || i.user_id AS id,
      COALESCE(i.display_name, i.name) AS name
    FROM json_each(?1) j CROSS JOIN identities i ON i.source = json_extract(j.value, '$[0]')
      AND i.tenant = json_extract(j.value, '$[1]') AND i.user_id = json_extract(j.value, '$[2]')`)
    .bind(JSON.stringify(parts)).all();
  return new Map((results || []).filter((r) => r.name).map((r) => [String(r.id), r.name]));
}

/** The teams `me` may follow for: those they manage, every team for the admin team; none holds. */
async function teamsFor(env, me) {
  if (isAdmin(me)) {
    const { results } = await env.DB.prepare('SELECT slug FROM teams ORDER BY name').all();
    return (results || []).map((r) => r.slug).filter((t) => !isHolding(t));
  }
  return managedTeams(me).filter((t) => !isHolding(t));
}

/**
 * What `me` follows and mutes, and what the teams they are on or follow for follow:
 * `{ me: { tech, area, org, person, account, thread }, teams: { [slug]: { tech, area, org } },
 * muted: { org }, may: [slug], names: { 'kind:id': name }, teamNames: { [slug]: name }, moved:
 * { 'kind:id': note } }`. `may` are the teams `me` may follow for (ui/follow.js offers them in its
 * dropdown), `names` what each followed or muted thing is called, a person's too, so that a list
 * of them needs nothing else, and `moved` what the daily count says of a technology or an area
 * they follow themselves (src/followcounts.js `personNotes`: it moved, or it is gone), as of
 * `now`.
 */
export async function followState(env, me, { now = new Date() } = {}) {
  const may = await teamsFor(env, me);
  const list = [...new Set([...(me.teams || []).map((t) => t.slug), ...may])];
  const [tech, by, teamTech, teamAreas, rules, muted, moved] = await Promise.all([
    personFollows(env, me.id),
    personFollowsBy(env, me.id),
    followsOfTeams(env, list),
    areasOfTeams(env, list),
    list.length ? loadRules(env) : [],
    mutedOf(env.DB, me.id),
    personNotes(env, me.id, now),
  ]);
  const teams = Object.fromEntries(list.map((t) => [t, {
    tech: teamTech[t] || [], area: teamAreas[t] || [], org: [],
  }]));
  for (const r of rules) {
    const org = followedOrg(r);
    if (org && teams[r.value] && !teams[r.value].org.includes(org)) {
      teams[r.value].org.push(org);
    }
  }
  Object.values(teams).forEach((t) => t.org.sort());
  const mine = {
    tech, area: by.area, org: by.org, person: by.person, account: by.account, thread: by.thread,
  };
  const all = (kind) => [...new Set([...mine[kind],
    ...Object.values(teams).flatMap((t) => t[kind] || []),
    ...(kind === 'org' ? muted : [])].map(String))];
  const [
    techNames, areaNames, orgNames, personNames, teamRows, accounts, threads,
  ] = await Promise.all([
    namesOf(env, `SELECT tech AS id, name FROM tech_stack WHERE tech IN (SELECT value FROM json_each(?1))
      ORDER BY team = 'admin' DESC, enabled DESC`, all('tech')),
    namesOf(env, `SELECT id, name FROM areas WHERE id IN (SELECT value FROM json_each(?1))
      ORDER BY team = 'admin' DESC, enabled DESC`, all('area')),
    namesOf(env, 'SELECT slug AS id, name FROM orgs WHERE slug IN (SELECT value FROM json_each(?1))', all('org')),
    namesOf(env, `SELECT p.id, ${NAME('p.id')} AS name FROM people p
      WHERE p.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?1))`, all('person')),
    namesOf(env, 'SELECT slug AS id, name FROM teams WHERE slug IN (SELECT value FROM json_each(?1))', list),
    accountNames(env, mine.account),
    namesOf(env, `SELECT thread AS id, COALESCE(NULLIF(title, ''), channel_name) AS name FROM threads
      WHERE thread IN (SELECT value FROM json_each(?1))`, mine.thread),
  ]);
  const names = {};
  for (const [kind, map] of [['tech', techNames], ['area', areaNames], ['org', orgNames], ['person', personNames],
    ['account', accounts], ['thread', threads]]) {
    for (const [id, name] of map) {
      names[`${kind}:${id}`] = name;
    }
  }
  return {
    me: mine,
    teams,
    muted: { org: muted },
    may,
    names,
    teamNames: Object.fromEntries(list.map((t) => [t, teamRows.get(t) || t])),
    moved,
  };
}

/**
 * Follow `res` of topic `target` as it is answered: with `confirmed`, what became of a draft it
 * followed (src/topicconfirm.js), whether this follow was new or the path followed already (a
 * second tab, a follow whose write failed before: one commit either way, from the blob read).
 */
async function confirmed(env, me, res, { follow, target, team = null }, confirm) {
  if (res.error || !follow) {
    return res;
  }
  const done = await confirm(env, String(target).trim(), {
    email: me.email || null, name: me.name || null, team,
  }).catch((e) => {
    console.error(JSON.stringify({
      route: 'topics', action: 'confirm', path: String(target), error: e.message,
    }));
    return { path: String(target).trim(), status: 'draft', pending: true };
  });
  return done ? { ...res, confirmed: done } : res;
}

/** A failed change: `{ error, status }`. */
const no = (error, status = 400) => ({ error, status });

/**
 * A change of what `me` or one of their teams follows or mutes, PUT /api/follows:
 * `{ kind, target, follow }` follows (`follow` false: no more) as `me`, with `team` as that team
 * (the admin team, or its managers); `{ kind: 'org', target, mute }` mutes a customer as `me`, or
 * (`mute` false) no more. `{ tech }` is `{ kind: 'tech', target: tech }`, as before. A team's
 * customer is a follow rule (`followOrg`, src/admin.js, which is given here as `followOrg`, so
 * that this module needs none of the admin routes), and whether `me` may follow a thread
 * (`mayFollowThread(key)`: may work it) is the caller's. `{ ok, changed }` or `{ error, status }`.
 *
 * A follow of a draft topic, a person's or a team's, confirms it as `me` (src/topicconfirm.js
 * `confirmTopic`, or `confirm` in its place: the preview's): `confirmed` says what came of it. An
 * unfollow undoes nothing.
 */
export async function changeFollow(env, me, body, {
  followOrg, mayFollowThread, confirm = confirmTopic,
} = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const kind = b.kind || 'tech';
  const target = b.target ?? b.tech;
  if (!KINDS.includes(kind)) {
    return no(`kind is ${KINDS.join(', ')}`);
  }
  if (target === undefined || target === null || String(target).trim() === '') {
    return no(`target: the ${NOUN[kind]}`);
  }
  if (b.mute !== undefined) {
    if (b.team) {
      return no('a mute is your own: leave out `team`');
    }
    if (!MUTE_KINDS.includes(kind)) {
      return no(`only a ${MUTE_KINDS.map((k) => NOUN[k]).join(' or a ')} is muted`);
    }
    const org = String(target).trim();
    if (b.mute === false) {
      const res = await setMark(env.DB, me.id, { org, mark: 'mute', at: null });
      return res.error ? no(res.error, res.status) : { ok: true, changed: res.was !== null };
    }
    // One or the other: muting a customer ends your follow of it.
    const res = await setMark(env.DB, me.id, { org, mark: 'mute' });
    if (res.error) {
      return no(res.error, res.status);
    }
    await setPersonFollowBy(env, {
      person: me.id, kind: 'org', target: org, follow: false,
    });
    return { ok: true, changed: true };
  }
  const follow = b.follow !== false;
  if (b.team) {
    const team = String(b.team).trim();
    if (!managesTeam(me, team)) {
      return no('you do not manage this team', 403);
    }
    if (!await env.DB.prepare('SELECT 1 FROM teams WHERE slug = ?').bind(team).first()) {
      return no('no such team', 404);
    }
    const by = me.email || String(me.id);
    console.log(JSON.stringify({
      route: 'follows', team, kind, target: String(target), follow, by: me.id,
    }));
    if (kind === 'tech') {
      const res = await setTeamFollow(env, {
        team, tech: String(target).trim(), follow, by,
      });
      return res.error ? no(res.error, res.status) : res;
    }
    if (kind === 'area') {
      const res = await setTeamFollowBy(env, {
        team, kind, target, follow, by,
      });
      return confirmed(env, me, res, { follow, target, team }, confirm);
    }
    if (kind === 'org') {
      const res = await followOrg(env, me, { team, org: String(target), follow });
      const out = await res.json().catch(() => ({}));
      return res.ok ? { ok: true, changed: true } : no(out.error || 'could not change it', res.status);
    }
    return no(`a team follows no ${NOUN[kind]}: a ${NOUN[kind]} is your own follow`);
  }
  // A thread you may not work is not yours to follow (nor to know of): as one that is none.
  if (follow && kind === 'thread' && !(mayFollowThread && await mayFollowThread(String(target).trim()))) {
    return no('no such thread', 404);
  }
  const res = kind === 'tech'
    ? await setPersonFollow(env, { person: me.id, tech: String(target).trim(), follow })
    : await setPersonFollowBy(env, {
      person: me.id, kind, target, follow,
    });
  if (res.error) {
    return no(res.error, res.status);
  }
  // One or the other: following a customer is acting on it, which lifts your mute.
  if (follow && kind === 'org') {
    await setMark(env.DB, me.id, { org: String(target).trim(), mark: 'mute', at: null });
  }
  return kind === 'area' ? confirmed(env, me, res, { follow, target }, confirm) : res;
}
