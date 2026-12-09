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
 * The Teams bot that adds people to a Teams team when asked (`@admin-bot add <address>`), by the
 * name people write after the @: src/adminreplay.js files a command Teams never delivered to it,
 * and src/post.js writes the addresses of whom such a command mentions.
 */

/** The name people address admin-bot by, unless `TEAMS_ADMIN_BOT` says another. */
export const DEFAULT_ADMIN_BOT = 'admin-bot';

/** The bot's name as people write it after the @, from the deployment's vars. */
export const adminBotName = (env) => String((env && env.TEAMS_ADMIN_BOT) || DEFAULT_ADMIN_BOT)
  .trim().replace(/^@/, '');
