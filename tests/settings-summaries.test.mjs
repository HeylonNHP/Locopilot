import { describe, expect, test } from '@jest/globals';

import {
  contextSummary,
  modelsSummary,
  promptSummary,
  providersSummary,
  safetySummary,
  webSearchSummary,
} from '../src/app/lib/settingsSummaries.ts';

describe('settings summaries', () => {
  test.each([
    [{ modelLabel: 'Qwen', compactionModel: null }, 'Qwen · compaction: default'],
    [{ modelLabel: 'Qwen', compactionModel: '' }, 'Qwen · compaction: same as main'],
    [
      { modelLabel: 'Qwen', compactionModel: 'm', compactionLabel: 'Mini' },
      'Qwen · compaction: Mini',
    ],
    [{ modelLabel: 'Qwen', compactionModel: 'm' }, 'Qwen · compaction: m'],
    [{ modelLabel: null, compactionModel: null }, 'no model · compaction: default'],
  ])('models %j', (args, expected) => {
    expect(modelsSummary(args)).toBe(expected);
  });

  test.each([
    ['1024000', '1,024,000 tokens'],
    ['', ''],
    ['  ', ''],
    ['abc', ''],
    ['0', ''],
    ['-5', ''],
  ])('context %j', (input, expected) => {
    expect(contextSummary(input)).toBe(expected);
  });

  test('safety, web search, prompt and providers', () => {
    expect(safetySummary({ yolo: true, redactSecrets: true })).toBe('YOLO · secrets redacted');
    expect(safetySummary({ yolo: false, redactSecrets: false })).toBe(
      'asks before commands · secrets raw'
    );
    expect(webSearchSummary({ enabledEngines: 7, citeSources: true })).toBe(
      '7 engines · citations on'
    );
    expect(webSearchSummary({ enabledEngines: 1, citeSources: false })).toBe(
      '1 engine · citations off'
    );
    expect(webSearchSummary({ enabledEngines: 0, citeSources: true })).toBe(
      'no engines enabled · citations on'
    );
    expect(promptSummary(false)).toBe('timestamps hidden');
    expect(providersSummary(0)).toBe('none yet');
    expect(providersSummary(1)).toBe('1 provider');
    expect(providersSummary(4)).toBe('4 providers');
  });
});
