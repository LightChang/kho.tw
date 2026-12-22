// 同一門課有多個來源時，上課地點取哪一筆
import test from 'node:test';
import assert from 'node:assert/strict';
import { bestLocation } from '../transform/resolve-relations.mjs';

const moe = {
  _source: 'moe-cc-detail',
  location: { address: '臺北市內湖路一段520號', addressPrecision: 'street', venueNameRaw: '臺北市內湖路一段520號' },
};
const taipei = (location) => ({ _source: 'taipei-cc', location });

test('臺北市聯網寫了場地，不被教育部的校本部地址蓋掉', () => {
  const loc = bestLocation([moe, taipei({ city: '臺北市', district: '內湖區', addressPrecision: 'venue-name-only', venueNameRaw: '康寧會館' })]);
  assert.equal(loc.venueNameRaw, '康寧會館');
  assert.equal(loc.address, undefined);
});

test('臺北市聯網沒寫場地時，照樣用教育部的地址', () => {
  const loc = bestLocation([moe, taipei({ city: '臺北市', addressPrecision: 'none' })]);
  assert.equal(loc.address, '臺北市內湖路一段520號');
});

test('只有教室名的其他來源（南投），仍用教育部的地址', () => {
  const loc = bestLocation([moe, { _source: 'nantou-cc-portal', location: { addressPrecision: 'venue-name-only', venueNameRaw: '活動教室6' } }]);
  assert.equal(loc.address, '臺北市內湖路一段520號');
});

test('臺北市聯網只寫「戶外」等於沒寫，用教育部的地址；寫「線上課程」則不掛實體地址', () => {
  const at = (venueNameRaw) => bestLocation([moe, taipei({ addressPrecision: 'venue-name-only', venueNameRaw })]);
  assert.equal(at('戶外').address, '臺北市內湖路一段520號');
  assert.equal(at('線上課程').address, undefined);
});
