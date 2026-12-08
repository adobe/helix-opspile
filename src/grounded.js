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

import { fold } from './mention-match.js';

/**
 * What a thread's title may be written from, and whether a title was (src/label.js
 * `titleThread`). Asked what a thread is about, the title model names something whatever the
 * thread says: for one whose only message was a mention and a caret ("@Ada ^", pointing at a
 * message above it), it named a technical problem that no message mentioned, and for thanks,
 * greetings and acknowledgements it named the example its instructions gave. So a message that
 * says nothing of its own is not read for a title (`saysNothing`), a thread of none but those gets
 * no title, and a title the model writes must name something the messages say (`grounded`). No
 * I/O.
 */

const WORD = /[\p{L}\p{N}]+/gu;
const wordsOf = (s) => fold(s).match(WORD) || [];

/**
 * The words that alone name nothing: greetings, thanks and acknowledgements, pings and pointers
 * ("bump", "see above", "any update?"), and the little words between them.
 */
const NOTHING = new Set(`hi hello hey hiya good morning welcome thanks thank thx ty ok okay k
  yes yep yeah no nope sure done great cool nice perfect awesome lgtm bump ping up same see
  above below fyi pls please cc again any update updates i you we it is the a an and or to for
  of on in so do will can be all everyone team folks guys this that here there me us too`
  .split(/\s+/));

/** A mention: `@` and a name, its next words while they are capitalized (`@Lind, Ada`). */
const MENTION = /@[\p{L}\p{N}][\p{L}\p{N}'’._-]*(?:,?[ \t]+\p{Lu}[\p{L}\p{N}'’._-]*){0,3}/gu;

/**
 * Whether a message says nothing of its own: no word is left once its mentions, emoji, pictures
 * (whose words, a file name, a title model cannot see) and `+1` are taken out, but those that
 * alone name nothing (NOTHING). "@Ada ^", "+1", ":eyes:", "Thanks @Bo!", "bump", "?" and a
 * picture alone say nothing; "@Ada can you check the purge" and a link do. Of 2,000 titles of
 * production's threads, 68 were of threads of none but such messages, and each was a guess or
 * said less than the thread's first words.
 */
export function saysNothing(body) {
  const text = String(body || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/^\s*Attachments:\s*$/gm, ' ')
    .replace(/:[a-z0-9_+'-]+:/gi, ' ')
    .replace(MENTION, ' ')
    .replace(/(^|\s)[+-]1(?=\s|$)/g, ' ');
  return wordsOf(text).every((w) => NOTHING.has(w));
}

/**
 * English words that nearly every English text has, and the little words of the other languages
 * people write in here (German, French, Spanish, Portuguese, Italian, Dutch), without those that
 * English has too, or a URL does ("es", "de": a locale).
 */
const ENGLISH = new Set(`the and is are to of it you we i this that for with can be have has not
  do does please thanks what how there my our your they at if but or would should could just from`
  .split(/\s+/));
const FOREIGN = new Set(`der das und ich nicht ist wir sie mit auf für ein eine einen zu dem sind
  haben auch noch bitte danke wie oder aber wenn dass kann können hier schon gibt uns euch ihr du
  le la les et pas vous nous je une des pour avec que qui sur dans cette mais merci bonjour
  el los las por para una pero muy está gracias hola não você com obrigado il che non sono grazie
  het een niet ik wij zijn`.split(/\s+/).map(fold));

/**
 * Whether `text` is in another language than English: most of its letters are of another script
 * (Japanese, Chinese, Cyrillic), or it has more of another language's little words than of
 * English's, and three at least. A title in English shares no word with a thread in German though
 * it says what the thread says, so `grounded` does not compare them. Alerts, logs and code have
 * few little words of any language, and are English here.
 */
export function otherLanguage(text) {
  const letters = String(text || '').match(/\p{L}/gu) || [];
  const other = letters.filter((c) => !/\p{Script=Latin}/u.test(c)).length;
  if (letters.length && other > letters.length / 2) {
    return true;
  }
  const words = wordsOf(text);
  const foreign = words.filter((w) => FOREIGN.has(w)).length;
  return foreign >= 3 && foreign > words.filter((w) => ENGLISH.has(w)).length;
}

/** The little words of English titles: they name nothing, in a title or in a message. */
const LITTLE = new Set(`a an the of for and or to in on at by with without from into onto over
  under after before about via vs not no is are be was were it its this that these those as up
  out off per than then when while what which who how why can do does new`.split(/\s+/));
/** And the words the title model is told to leave out (src/label.js `omit`): they name nothing. */
const FILLER = new Set(`support help issue issues inquiry question questions request requests
  discussion thread`.split(/\s+/));

/**
 * Words that say what kind of talk a thread is (a meeting, a welcome, a follow-up), not what it is
 * about: a title of none but those and little words ("Meeting scheduling", for "Wednesday 3pm
 * works for us") guesses no topic, and needs no word of the messages.
 */
const KIND = new Set(`meeting meetings call calls sync scheduling schedule scheduled rescheduling
  time availability introduction introductions intro welcome greeting greetings onboarding access
  follow up followup update updates status confirmation confirmed thanks feedback next steps`
  .split(/\s+/));

/**
 * The endings a word takes ("purging", "invalidation", "libraries", "deployed"): a word without
 * them, keeping three letters at least, is its stem ("purg", "invalid", "librar", "deploy").
 */
const ENDING = /(?<=^[\p{L}\p{N}]{3,}?)(?:izations?|ations?|ings?|ments?|ness|ities|ity|ies|ied|ures?|ates?|ated|ions?|ers?|ed|es|ly|e|s|y)$/u;
const stem = (w) => w.replace(ENDING, '');

/**
 * Whether `title` names something that `messages` (`{ body }`) say: one of its words is one of
 * theirs, give or take its ending (`stem`: "purging" is "purge"; "config" is "configuration" and
 * "log" "login", a stem that starts the other), a word of two ("MX") as it is, or it names only
 * the kind of talk (KIND). A title that names nothing (only little words and FILLER) names nothing
 * they say. A thread in another language is not compared (`otherLanguage`).
 *
 * One word is enough: a title says in eight words what a thread says in many, in words of its own,
 * and asking for more of them in common would take the good titles of the many threads that are
 * paraphrased. Of 2,000 titles of production's threads, 117 shared no word with the messages they
 * were written from, nearly all of them made up: a guess at a support topic, and the example of the
 * title model's instructions, copied for a reply that named nothing. About a dozen said in other
 * words what a short message said, and those threads show their first words instead. Of 400 alert
 * titles, one shared no word with its alert: the model saying, in a title, that it found none.
 */
export function grounded(title, messages) {
  const text = (messages || []).map((m) => String((m && m.body) || '')).join('\n');
  if (otherLanguage(text)) {
    return true;
  }
  const said = wordsOf(text).filter((w) => w.length >= 2 && !LITTLE.has(w) && !ENGLISH.has(w));
  const whole = new Set(said);
  const stems = [...new Set(said.filter((w) => w.length >= 3).map(stem))];
  const named = wordsOf(title).filter((w) => w.length >= 2 && !LITTLE.has(w) && !FILLER.has(w));
  if (named.length && named.every((w) => KIND.has(w))) {
    return true;
  }
  return named.some((w) => {
    if (w.length === 2) {
      return whole.has(w);
    }
    const t = stem(w);
    return stems.some((m) => m === t || (Math.min(m.length, t.length) >= 3
      && (m.startsWith(t) || t.startsWith(m))));
  });
}
