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

/**
 * The platforms opspile reads, by the `source` of their threads. `portal` is the customer
 * portal, a Worker of this repository (src/portal/), read as a platform all the same
 * (src/portalsource.js).
 */
export const PLATFORMS = ['slack', 'teams', 'discord', 'portal'];

const NAMES = {
  slack: 'Slack', teams: 'Microsoft Teams', discord: 'Discord', portal: 'Customer Portal',
};

/** A platform's name in prose: "Slack", "Microsoft Teams", "Discord", "Customer Portal". */
export const platformName = (source) => NAMES[source] || String(source || 'unknown');

/** The account people connect for a platform: "Slack", "Microsoft", "Discord". */
export const accountName = (source) => (source === 'teams' ? 'Microsoft' : platformName(source));

/** Letters and digits only, lowercased: `Acme Corp` and `acme-corp` are the same name. */
const bare = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * A customer portal channel's group (`channels.group_name`, its customer's name) when it says
 * more than the channel's own name: `Acme Inc.` for `aem-acme-2`, nothing for `acme-corp` in
 * `Acme Corp` or a channel grouped under its own name. '' for other platforms.
 */
export const portalGroup = (c, name = c.channel_name || c.name) => {
  const group = String(c.group_name || '').trim();
  return c.source === 'portal' && group && bare(group) !== bare(name) ? group : '';
};

/**
 * A channel's name as people know it (a `channels` row, or one joined to it): on Teams with its
 * team first (`acme-support › Main`); on the customer portal with its customer's name first
 * (`Acme Inc. › #aem-acme-2`, `portalGroup`), since a customer's second channel is only
 * numbered; elsewhere `#name`.
 */
export function channelText(c, name = c.channel_name || c.name || c.channel_id || '') {
  const group = String(c.group_name || '').trim();
  if (c.source === 'teams' && group) {
    return `${group} › ${name}`;
  }
  const org = portalGroup(c, name);
  return org ? `${org} › #${name}` : `#${name}`;
}
