import assert from 'node:assert/strict';
import test from 'node:test';
import {
  convertConfig,
  decodeBase64Utf8,
  decodeJwt,
  decodeUnicodeEscape,
  encodeBase64Utf8,
  encodeUnicodeEscape,
} from './configConverter.ts';

test('converts YAML -> Properties -> JSON roundtrip', () => {
  const yaml = 'server:\n  port: 8080\nspring:\n  profiles:\n    - dev\n    - prod\n';
  const props = convertConfig(yaml, 'yaml', 'properties');
  assert.ok(props.includes('server.port=8080'));
  assert.ok(props.includes('spring.profiles[0]=dev'));
  assert.ok(props.includes('spring.profiles[1]=prod'));

  const json = convertConfig(props, 'properties', 'json');
  const parsed = JSON.parse(json);
  assert.equal(parsed.server.port, 8080);
  assert.deepEqual(parsed.spring.profiles, ['dev', 'prod']);
});

test('Base64 & Unicode UTF-8 roundtrip', () => {
  const text = '你好 VeloTerm 🚀';
  const b64 = encodeBase64Utf8(text);
  assert.equal(decodeBase64Utf8(b64), text);

  const uni = encodeUnicodeEscape('中文Test');
  assert.equal(uni, '\\u4e2d\\u6587Test');
  assert.equal(decodeUnicodeEscape(uni), '中文Test');
});

test('decodes JWT token header and payload', () => {
  // {"alg":"HS256","typ":"JWT"}.{"sub":"123","exp":2000000000}.sig
  const token =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMiLCJleHAiOjIwMDAwMDAwMDB9.sig';
  const res = decodeJwt(token);
  assert.equal(JSON.parse(res.header).alg, 'HS256');
  assert.equal(JSON.parse(res.payload).sub, '123');
  assert.equal(res.exp, 2000000000);
  assert.equal(res.signature, 'sig');
});
