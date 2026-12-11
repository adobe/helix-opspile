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

// A made-up status.adobe.com document: two products of two clouds, written and canned updates.
const T = (h) => Math.floor(Date.UTC(2026, 11, 10, h) / 1000);
export const ADOBE_EVENTS = {
  incidentEvent: {
    incidents: {
      100: {
        id: '100',
        clouds: { 1: { id: '1', name: 'Cloud One', cloudProducts: ['11'] }, 2: { id: '2', name: 'Cloud Two', cloudProducts: ['22'] } },
        products: {
          11: {
            id: '11',
            name: 'Product Eleven',
            startedOn: T(8),
            endedOn: 0,
            history: {
              a: {
                status: 'Opened', severity: 'Major', customerImpact: 'Some', operationsImpact: 'Availability', messageType: 'Canned', messageTime: T(8), statusTime: T(8), messageToken: 'm.canned', serviceImpact: { productOfferings: ['o1'] }, locationImpact: { serviceEnvironments: ['e1'], serviceRegions: ['EMEA'] },
              },
              b: {
                status: 'Opened', severity: 'Major', customerImpact: 'Some', operationsImpact: 'Availability', messageType: 'Custom', messageTime: T(9), statusTime: T(9), messageToken: 'm.custom', serviceImpact: { productOfferings: ['o1'] }, locationImpact: { serviceEnvironments: ['e1'], serviceRegions: ['EMEA'] },
              },
              c: {
                status: 'Closed', severity: 'Trivial', customerImpact: 'None', operationsImpact: 'None', messageType: 'Canned', messageTime: T(10), statusTime: T(10), messageToken: 'm.closed',
              },
            },
          },
          22: {
            id: '22',
            name: 'Product Twenty-Two',
            startedOn: T(8),
            endedOn: 0,
            history: {
              a: {
                status: 'Opened', severity: 'Minor', customerImpact: 'Some', operationsImpact: 'Performance', messageType: 'Canned', messageTime: T(8), messageToken: 'm.canned', serviceImpact: { productOfferings: ['o2'] }, locationImpact: { serviceEnvironments: ['e2'] },
              },
            },
          },
        },
        offerings: { o1: { id: 'o1', name: 'Offering One' }, o2: { id: 'o2', name: 'Offering Two' } },
        environments: { e1: { id: 'e1', name: 'Tier (Cloud - R1 - Cluster7 - Prod)' }, e2: { id: 'e2', name: 'Other (R2)' } },
      },
    },
    messages: {
      en: {
        'm.canned': { textMessage: 'We are investigating an availability issue.' },
        'm.custom': { textMessage: 'Some customers may see <b>errors</b> publishing.' },
        'm.closed': { textMessage: 'We resolved the issue.' },
      },
      de: { 'm.canned': { textMessage: 'Nicht diese.' } },
    },
  },
  maintenanceEvent: {
    maintenance: {
      CHG1: {
        id: 'CHG1',
        status: 'Scheduled',
        type: 'Planned',
        scheduledDate: T(20),
        startedOn: 0,
        completedOn: 0,
        clouds: { 1: { id: '1', cloudProducts: ['11'] } },
        products: {
          11: {
            id: '11',
            name: 'Product Eleven',
            history: {
              a: {
                status: 'Scheduled', messageType: 'Canned', messageTime: T(7), messageToken: 'm.maint',
              },
            },
          },
        },
      },
    },
    messages: { en: { 'm.maint': { textMessage: 'We will update a service.' } } },
  },
};
