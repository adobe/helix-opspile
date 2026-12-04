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

/** Trusted host KV for the published identity loader. Store its opaque record in one slot
 * per key, not one per refile. Only the same assignment can read it. A refile replaces it
 * on the next enrollment, without parsing key material or changing the immutable thread ID.
 * No part of this adapter (or the identity it loads) is mounted in the guest Workspace.
 */
export function identityStorage(storage, assignment, live) {
  if (!assignment) {
    throw new Error('Untracked requester assignment');
  }
  const view = (kv) => ({
    async get(key) {
      const record = await kv.get(key);
      if (!live()) {
        throw new Error('Enrollment ended');
      }
      return record?.assignment === assignment ? record.value : undefined;
    },
    put(key, value) {
      if (!live()) {
        throw new Error('Enrollment ended');
      }
      return kv.put(key, { assignment, value });
    },
  });
  return {
    get: view(storage).get,
    transaction: (f) => storage.transaction((tx) => f(view(tx))),
  };
}
