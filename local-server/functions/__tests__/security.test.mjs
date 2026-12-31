import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeEqual, headerSecretOk, envFirst } from '../_lib/security.mjs';
import { fakeReq } from './helpers.mjs';

test('safeEqual', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual(null, 'x'), false);
  assert.equal(safeEqual(undefined, undefined), false);
  assert.equal(safeEqual(['abc'], 'abc'), false);
});

test('headerSecretOk fails closed when the secret is missing or empty', () => {
  const req = fakeReq({ headers: { 'x-webhook-secret': '' } });
  assert.equal(headerSecretOk(req, 'x-webhook-secret', undefined), false);
  assert.equal(headerSecretOk(req, 'x-webhook-secret', ''), false);
  assert.equal(headerSecretOk(fakeReq(), 'x-webhook-secret', undefined), false);
});

test('headerSecretOk accepts the right secret, case-insensitive header name', () => {
  const req = fakeReq({ headers: { 'X-Webhook-Secret': 's3cret' } });
  assert.equal(headerSecretOk(req, 'X-Webhook-Secret', 's3cret'), true);
  assert.equal(headerSecretOk(req, 'x-webhook-secret', 's3cret!'), false);
});

test('headerSecretOk refuses repeated headers', () => {
  const req = fakeReq({ headers: { 'x-webhook-secret': ['s3cret', 's3cret'] } });
  assert.equal(headerSecretOk(req, 'x-webhook-secret', 's3cret'), false);
});

test('envFirst falls back and skips empty values', () => {
  assert.equal(envFirst({ A: '', B: 'b' }, 'A', 'B'), 'b');
  assert.equal(envFirst({ A: 'a', B: 'b' }, 'A', 'B'), 'a');
  assert.equal(envFirst({}, 'A', 'B'), undefined);
});
