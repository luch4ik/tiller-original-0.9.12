import assert from 'node:assert/strict';
import test from 'node:test';
import { tr } from './i18n';
import { setLanguage, getLanguage, setShowLaptopSessions, getShowLaptopSessions } from './preferences';

test('language and laptop visibility are independent device preferences', () => {
  setShowLaptopSessions(false);
  setLanguage('ru');
  assert.equal(getShowLaptopSessions(), false);
  assert.equal(getLanguage(), 'ru');
  assert.equal(tr('Settings'), 'Настройки');
  assert.equal(tr('provider/exact-model'), 'provider/exact-model');
  setShowLaptopSessions(true);
  setLanguage('en');
  assert.equal(tr('Settings'), 'Settings');
});
