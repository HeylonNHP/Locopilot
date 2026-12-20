/**
 * SettingsSection (src/components/SettingsModal/SettingsSection.tsx), rendered
 * to static HTML: the disclosure attributes and the rule that collapsed
 * content stays in the page (hidden, not removed), so the modal's fields keep
 * their state and are still validated on Save.
 */

import { describe, expect, test } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import SettingsSection from '../src/components/SettingsModal/SettingsSection.tsx';

function render(props) {
  return renderToStaticMarkup(
    createElement(
      SettingsSection,
      { title: 'Models', ...props },
      createElement('input', { id: 'x' })
    )
  );
}

describe('SettingsSection', () => {
  test('is collapsed by default, with the content mounted but hidden', () => {
    const html = render({});
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('<input id="x"/>');
    expect(html).toMatch(/class="settings-section-body" hidden=""/);
  });

  test('defaultOpen starts it expanded', () => {
    const html = render({ defaultOpen: true });
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toMatch(/settings-section-body" hidden/);
  });

  test('the controlled open prop wins over defaultOpen', () => {
    expect(render({ defaultOpen: true, open: false })).toContain('aria-expanded="false"');
    expect(render({ defaultOpen: false, open: true })).toContain('aria-expanded="true"');
  });

  test('the header controls the body by id', () => {
    const html = render({});
    const controls = /aria-controls="([^"]+)"/.exec(html)?.[1];
    expect(controls).toBeTruthy();
    expect(html).toContain(`id="${controls}"`);
  });

  test('the summary shows only while collapsed', () => {
    expect(render({ summary: 'Qwen' })).toContain('settings-section-summary');
    expect(render({ summary: 'Qwen', defaultOpen: true })).not.toContain(
      'settings-section-summary'
    );
  });
});
