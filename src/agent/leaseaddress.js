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

const PATH = /^(\/lease\/([a-f0-9]{64})\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})(?:\/job\/[A-Za-z0-9_-]{24})?$/;

/** The two canonical upgrade addresses only. Preserve the full child URL for fetchBroker,
 * which alone knows which signed job is pending. Never resolve or normalize a suffix here.
 */
export function leaseAddress(raw) {
  const url = new URL(raw);
  const match = PATH.exec(url.pathname);
  return match && raw === url.origin + url.pathname
    ? { origin: url.origin, id: match[2], endpoint: url.origin + match[1] } : null;
}
