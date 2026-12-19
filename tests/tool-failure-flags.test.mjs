/** A fetch that failed says so in `isError`, which lets a sub-agent retry it. */

import { expect, test } from '@jest/globals';

import { handleToolCall } from '../src/tools/tools.ts';

test.each([
  ['fetch_url', { url: 'http://127.0.0.1:1/' }],
  ['fetch_image', { source: '/no/such/image.png' }],
])('%s flags a failure', async (name, args) => {
  const result = await handleToolCall(name, args);
  expect(result.isError).toBe(true);
});
