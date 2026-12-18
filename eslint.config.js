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
import globals from 'globals';
import { recommended } from '@adobe/eslint-config-helix';

export default [
  {
    ignores: ['node_modules/**', '**/.wrangler/**', '**/.cloudflare/**', 'coverage/**', 'dist/**', 'graphviz/node_modules', 'portal/node_modules'],
  },
  {
    ...recommended,
    files: ['src/**/*.js', 'test/**/*.js', 'scripts/**/*.mjs'],
    languageOptions: {
      ...recommended.languageOptions,
      // Import attributes: src/index.js imports the pages' scripts as text.
      ecmaVersion: 'latest',
      globals: {
        ...recommended.languageOptions.globals,
        ...globals.serviceworker,
        WebSocketPair: 'readonly',
        WebSocketRequestResponsePair: 'readonly',
      },
    },
    rules: {
      ...recommended.rules,
      // Workers runtime modules, and packages that only declare `exports` (the resolver does
      // not read them).
      'import/no-unresolved': ['error', { ignore: ['^cloudflare:', '^agents(/|$)', '^@earendil-works/', '^@modelcontextprotocol/', '^@cloudflare/computer/', '^@ai-ecoverse/slicc-kernel(/|$)', '^@ai-ecoverse/wasm-tls-engine(/|$)', '^@ai-ecoverse/pi-durable-extras(/|$)'] }],
      // console is how a Worker writes to Workers Logs.
      'no-console': 'off',
      'max-len': ['error', 100, 2, {
        ignoreUrls: true,
        ignoreStrings: true,
        ignoreTemplateLiterals: true,
        ignoreRegExpLiterals: true,
      }],
    },
  },
  {
    // Build scripts and tests may use dev dependencies (esbuild for scripts/ui-markdown.mjs).
    files: ['test/**/*.js', 'scripts/**/*.mjs'],
    rules: {
      'import/no-extraneous-dependencies': ['error', { devDependencies: true }],
    },
  },
  {
    // The pages' scripts (src/page.js inlines them into ui/*.html): browser code. The pages'
    // own are module scripts; app.js, header.js and menu.js, which every page runs, are classic
    // ones.
    ...recommended,
    files: ['ui/**/*.js'],
    languageOptions: {
      ...recommended.languageOptions,
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: {
        ...globals.browser,
        // The pages' addresses, src/address.js, bundled (`address.js` in every page).
        Address: 'readonly',
        // The markdown renderer, src/ui-markdown.js, bundled (`markdown.js` in the page).
        Markdown: 'readonly',
        // The knowledge-base editor's text field, src/ui-editor.js, bundled (`editor.js`).
        Editor: 'readonly',
        // Every page's header, ui/header.js.
        Header: 'readonly',
        // Your menu, every page's, ui/menu.js.
        Menu: 'readonly',
        // Closed dialogs leaving the page, ui/app.js (every page's).
        Dialog: 'readonly',
        // The team order's model, ui/rank.js (the inbox).
        Rank: 'readonly',
        // The preview of attached files, ui/table.js (the inbox).
        Table: 'readonly',
        // Markdown formatting in a text box, ui/writing.js (the inbox, the customer portal).
        Writing: 'readonly',
        // A rich text box, ui/richtext.js (the customer portal).
        RichText: 'readonly',
        // A customer's stack drawing, ui/stack.js (the inbox, a team's overview in Teams).
        Stack: 'readonly',
        // The notification troubleshooter's steps, ui/notifyhelp.js (every page with your menu).
        NotifyHelp: 'readonly',
        Tour: 'readonly',
        // What to follow, suggested and found, ui/followsuggest.js (every page with your menu).
        FollowSuggest: 'readonly',
        // Following and muting, every page's Follow button and your menu's Following, ui/follow.js.
        Follow: 'readonly',
        // The search box's names, matched as you type, ui/searchnames.js (the inbox).
        SearchNames: 'readonly',
        // The Topics page's graph, ui/topicgraph.js, its sidebar's lists, ui/topicnav.js, its
        // space, ui/topicspace.js, and its drawing, ui/topicview.js.
        TopicGraph: 'readonly',
        TopicNav: 'readonly',
        TopicSpace: 'readonly',
        TopicView: 'readonly',
        // The Topics page's trends: their counting, ui/trends.js, and their chart, ui/trendview.js.
        Trends: 'readonly',
        TrendView: 'readonly',
        // Its New and proposed, ui/topicnew.js.
        TopicNew: 'readonly',
        // A team's or a customer's agent, ui/agent.js (in Teams and Customers, ui/admin.js).
        Agent: 'readonly',
        // What a team's and a customer's overviews are drawn with, ui/overview.js.
        Overview: 'readonly',
        // A team's overview, ui/team.js (in Teams, ui/admin.js).
        TeamView: 'readonly',
        // A customer's overview, ui/customer.js (in Customers, ui/admin.js).
        CustomerView: 'readonly',
        // The knowledge base's sidebar, ui/kbchat.js (in Teams and Customers, ui/admin.js).
        KbChat: 'readonly',
        // A person's parts, as both people cards draw them, ui/person.js (the inbox, Teams).
        Person: 'readonly',
        // The sidebar of Teams, Customers and Topics, ui/sidenav.js.
        SideNav: 'readonly',
        // What waits in Teams and Customers: the sidebar's Review entry, ui/review.js.
        Review: 'readonly',
        // Content swaps that fade in, ui/app.js.
        Swap: 'readonly',
        // Links to the app opened in it, installed, ui/app.js.
        Launch: 'readonly',
      },
    },
    rules: {
      ...recommended.rules,
      // The pages' layout: one-line ifs and objects, several statements on a line, helpers
      // after the code that calls them, DOM nodes' own __fields. Correctness rules stay on.
      curly: 'off',
      'max-statements-per-line': 'off',
      'object-property-newline': 'off',
      'object-curly-newline': 'off',
      'newline-per-chained-call': 'off',
      'no-use-before-define': ['error', { functions: false, classes: false, variables: false }],
      'no-underscore-dangle': 'off',
      'no-nested-ternary': 'off',
      'no-continue': 'off',
      'no-plusplus': 'off',
      'no-bitwise': 'off',
      'prefer-destructuring': 'off',
      'no-param-reassign': ['error', { props: false }],
      'max-len': 'off',
    },
  },
  {
    files: ['ui/app.js', 'ui/header.js', 'ui/menu.js'],
    languageOptions: { sourceType: 'script' },
  },
];
