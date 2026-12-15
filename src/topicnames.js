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
 * Who the inbox's topic drafts are by, and what their names may not say: shared by the cron that
 * writes them (src/topicdrafts.js) and the knowledge-base agent's review of them
 * (src/agent/topicreview.js), which runs in the agent and so imports nothing of the cron's.
 */

/** Who the cron writes as (`generated.by`), and whose drafts it removes. */
export const BY = 'inbox:topics';

/** Whether `text` names one of `names` (customers' names and slugs), as a word. */
export function namesOne(text, names) {
  const t = ` ${String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return names.some((n) => {
    const w = String(n || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return w.length >= 3 && t.includes(` ${w} `);
  });
}
