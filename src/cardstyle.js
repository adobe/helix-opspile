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
 * The link preview card's styles (src/card.js `cardCss`), as the Worker bundles them: a module
 * of its own, since only the bundler takes stylesheets as text (scripts/dev-ui.mjs reads the same
 * files from disk).
 */

import fontsCss from '../ui/spectrum-fonts.css' with { type: 'text' };
import cardStylesheet from '../ui/spectrum-card.css' with { type: 'text' };
import { cardCss } from './card.js';

export const CARD_CSS = cardCss(fontsCss, cardStylesheet);
