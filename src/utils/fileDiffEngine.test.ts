import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareJsonDiff, prepareTextDiff, looksLikeJson } from './fileDiffEngine.ts';

test('JSON key sorting produces identical output regardless of input order', () => {
  const left = '{"b": 2, "a": {"y": 10, "x": 20}}';
  const right = '{"a": {"x": 20, "y": 10}, "b": 2}';
  const res = prepareJsonDiff(left, right, {
    looseTypeEquality: false,
    ignoreValueCase: false,
    ignoreKeyCase: false,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.leftDisplay, res.rightDisplay);
    assert.equal(res.stats.ignoredTypeCount, 0);
  }
});

test('JSON looseTypeEquality treats "1" == 1 and "true" == true as equal', () => {
  const left = '{"count": "1", "ratio": 1.5, "enabled": "true", "empty": ""}';
  const right = '{"count": 1, "ratio": "1.50", "enabled": true, "empty": 0}';

  const strictRes = prepareJsonDiff(left, right, {
    looseTypeEquality: false,
    ignoreValueCase: false,
    ignoreKeyCase: false,
  });
  assert.equal(strictRes.ok, true);
  if (strictRes.ok) {
    assert.notEqual(strictRes.leftDisplay, strictRes.rightDisplay);
  }

  const looseRes = prepareJsonDiff(left, right, {
    looseTypeEquality: true,
    ignoreValueCase: false,
    ignoreKeyCase: false,
  });
  assert.equal(looseRes.ok, true);
  if (looseRes.ok) {
    // count, ratio, enabled 对齐；empty "" vs 0 不应误判相等
    assert.equal(looseRes.stats.ignoredTypeCount, 3);
    assert.notEqual(looseRes.leftDisplay, looseRes.rightDisplay);
    const parsedRight = JSON.parse(looseRes.rightDisplay);
    assert.equal(parsedRight.count, '1');
    assert.equal(parsedRight.ratio, 1.5);
    assert.equal(parsedRight.enabled, 'true');
    assert.equal(parsedRight.empty, 0);
  }
});

test('JSON ignoreValueCase and ignoreKeyCase work independently', () => {
  const left = '{"UserName": "Alice", "Role": "Admin"}';
  const right = '{"username": "alice", "role": "ADMIN"}';

  const onlyValue = prepareJsonDiff(left, right, {
    looseTypeEquality: false,
    ignoreValueCase: true,
    ignoreKeyCase: false,
  });
  assert.equal(onlyValue.ok, true);
  if (onlyValue.ok) {
    assert.equal(onlyValue.stats.ignoredKeyCaseCount, 0);
    assert.equal(onlyValue.stats.ignoredValueCaseCount, 0);
    assert.notEqual(onlyValue.leftDisplay, onlyValue.rightDisplay);
  }

  const onlyKey = prepareJsonDiff(left, right, {
    looseTypeEquality: false,
    ignoreValueCase: false,
    ignoreKeyCase: true,
  });
  assert.equal(onlyKey.ok, true);
  if (onlyKey.ok) {
    assert.equal(onlyKey.stats.ignoredKeyCaseCount, 2);
    assert.equal(onlyKey.stats.ignoredValueCaseCount, 0);
    assert.notEqual(onlyKey.leftDisplay, onlyKey.rightDisplay);
  }

  const both = prepareJsonDiff(left, right, {
    looseTypeEquality: false,
    ignoreValueCase: true,
    ignoreKeyCase: true,
  });
  assert.equal(both.ok, true);
  if (both.ok) {
    assert.equal(both.stats.ignoredKeyCaseCount, 2);
    assert.equal(both.stats.ignoredValueCaseCount, 2);
    assert.equal(both.leftDisplay, both.rightDisplay);
  }
});

test('JSON boolean string with ignoreValueCase ("TRUE" == true)', () => {
  const left = '{"ok": true}';
  const right = '{"ok": "TRUE"}';
  const res = prepareJsonDiff(left, right, {
    looseTypeEquality: true,
    ignoreValueCase: true,
    ignoreKeyCase: false,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.leftDisplay, res.rightDisplay);
    assert.equal(res.stats.ignoredTypeCount, 1);
  }
});

test('JSON parse error reports which side failed', () => {
  const res = prepareJsonDiff('{bad', '{"a": 1}', {
    looseTypeEquality: false,
    ignoreValueCase: false,
    ignoreKeyCase: false,
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.leftError);
    assert.equal(res.rightError, null);
  }
});

test('Text diff ignoreCase aligns matching lines while preserving left casing', () => {
  const left = 'Hello World\nLine Two\nOnly Left';
  const right = 'hello world\nExtra Line\nLINE TWO';
  const res = prepareTextDiff(left, right, {
    ignoreCase: true,
    ignoreTrimWhitespace: true,
  });
  assert.equal(res.ignoredCaseCount, 2);
  assert.equal(res.rightDisplay, 'Hello World\nExtra Line\nLine Two');
});

test('looksLikeJson detects valid object/array JSON', () => {
  assert.equal(looksLikeJson('  {"a": 1}  '), true);
  assert.equal(looksLikeJson('[1, 2]'), true);
  assert.equal(looksLikeJson('hello world'), false);
  assert.equal(looksLikeJson('{invalid}'), false);
});
