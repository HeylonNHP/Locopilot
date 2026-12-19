/** A message that already has a database id is never saved a second time. */

import { describe, expect, test } from '@jest/globals';

import { mergeClientMessages } from '../src/services/clientMessageMerge.ts';
import { PendingSessionWrite, planSessionWrite } from '../src/services/pendingSessionWrite.ts';

const user = (content, id) => ({ role: 'user', content, ...(id === undefined ? {} : { id }) });
const reply = (content, id) => ({ role: 'assistant', content, id });

describe('mergeClientMessages', () => {
  test('appends nothing already saved when an earlier message differs', () => {
    const fresh = [user('hi', 1), reply('stripped', 2), user('next', 3)];
    const client = [user('hi', 1), reply('<|endoftext|>stripped', 2), user('next', 3), user('new')];
    expect(mergeClientMessages(fresh, client).map((m) => m.content)).toEqual([
      'hi',
      'stripped',
      'next',
      'new',
    ]);
  });

  test('does not resurrect a row that was replaced', () => {
    const fresh = [user('summary', 10)];
    expect(mergeClientMessages(fresh, [user('old', 1)])).toEqual(fresh);
  });
});

describe('PendingSessionWrite', () => {
  const save = (pending, fresh) => {
    const batch = pending.take();
    const written = batch.build(fresh);
    batch.commit();
    return written.map((m) => m.content);
  };

  test('a replacement holds what was queued, so it is not appended again', () => {
    const pending = new PendingSessionWrite();
    const steer = user('steer');
    pending.append(steer);
    pending.replaceWith([user('summary'), steer]);
    expect(save(pending, [user('old')])).toEqual(['summary', 'steer']);
    expect(pending.isEmpty).toBe(true);
  });

  test('what is queued after a replacement goes in the same write, once', () => {
    const pending = new PendingSessionWrite();
    pending.replaceWith([user('summary')]);
    pending.append(user('later'));
    expect(save(pending, [user('old')])).toEqual(['summary', 'later']);
    expect(pending.isEmpty).toBe(true);
  });

  test('a batch that is not committed is written again', () => {
    const pending = new PendingSessionWrite();
    pending.append(user('a'));
    pending.take();
    expect(save(pending, [])).toEqual(['a']);
  });

  test('commit keeps what was queued while the write ran', () => {
    const pending = new PendingSessionWrite();
    pending.append(user('a'));
    const batch = pending.take();
    pending.append(user('b'));
    batch.commit();
    expect(save(pending, [user('a')])).toEqual(['a', 'b']);
  });
});

describe('planSessionWrite', () => {
  const syncMarks = (next) => next.map((m) => ({ ...m, marked: true }));
  const plan = ({ replaced, marksDirty }) => {
    const pending = new PendingSessionWrite();
    if (replaced) pending.replaceWith([user('summary')]);
    pending.append(user('new'));
    return planSessionWrite(pending.take(), { marksDirty, syncMarks });
  };

  test.each([
    { replaced: false, marksDirty: false, kind: 'append', contents: ['new'] },
    { replaced: true, marksDirty: false, kind: 'replace', contents: ['summary', 'new'] },
    { replaced: true, marksDirty: true, kind: 'replace', contents: ['summary', 'new'] },
  ])('replaced=$replaced marksDirty=$marksDirty: $kind', ({ kind, contents, ...batch }) => {
    const result = plan(batch);
    expect(result.kind).toBe(kind);
    expect(result.messages.map((m) => m.content)).toEqual(contents);
  });

  test('a mark change rebuilds from the stored rows and syncs all of them', () => {
    const result = plan({ replaced: false, marksDirty: true });
    expect(result.kind).toBe('rebuild');
    const built = result.build([user('stored', 1)]);
    expect(built.map((m) => [m.content, m.marked])).toEqual([
      ['stored', true],
      ['new', true],
    ]);
  });
});
