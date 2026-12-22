import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixSignupUrl, signupUrlOf } from '../src/lib/data.mjs';

test('報名網址：失效的改連目前的頁面，其他照來源', () => {
  assert.equal(fixSignupUrl('https://www.zzcc.tp.edu.tw/class/class.asp'), 'https://www.zzcc.tp.edu.tw/');
  assert.equal(fixSignupUrl('https://wuchyuan.twcu.org.tw/course/detail/cus-1/x'), 'https://wuchyuan.twcu.org.tw/course/m_index.php');
  assert.equal(fixSignupUrl('https://www.nhcc.org.tw/'), 'https://www.nhcc.org.tw/');
});
test('報名網址：停開與已上完的課沒有', () => {
  const s = [{ url: 'https://a.tw/' }];
  assert.equal(signupUrlOf({ sources: s, enrollment: { status: 'cancelled' } }), '');
  assert.equal(signupUrlOf({ sources: s, schedule: { endDate: '2020-01-01' } }), '');
  assert.equal(signupUrlOf({ sources: s, enrollment: { status: 'open' } }), 'https://a.tw/');
  assert.equal(signupUrlOf({}), '');
});
