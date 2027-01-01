import test from 'node:test';
import assert from 'node:assert/strict';
import { getSafeExternalUrl } from '../url-safety';

test('accepts valid https and http job application URLs', () => {
  assert.equal(
    getSafeExternalUrl('https://jobs.example.com/roles/123?ref=advisor'),
    'https://jobs.example.com/roles/123?ref=advisor'
  );
  assert.equal(
    getSafeExternalUrl('http://careers.example.org/apply'),
    'http://careers.example.org/apply'
  );
  assert.equal(
    getSafeExternalUrl('  HTTPS://Example.COM/jobs/42  '),
    'https://example.com/jobs/42'
  );
});

test('rejects unsafe URL schemes', () => {
  assert.equal(getSafeExternalUrl('javascript:alert(1)'), null);
  assert.equal(getSafeExternalUrl('JAVASCRIPT:void(0)'), null);
  assert.equal(getSafeExternalUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(getSafeExternalUrl('file:///etc/passwd'), null);
  assert.equal(getSafeExternalUrl('vbscript:msgbox(1)'), null);
  assert.equal(getSafeExternalUrl('blob:https://example.com/1234'), null);
  assert.equal(getSafeExternalUrl('mailto:jobs@example.com'), null);
});

test('rejects empty, null, malformed, relative, and control-character inputs', () => {
  assert.equal(getSafeExternalUrl(null), null);
  assert.equal(getSafeExternalUrl(undefined), null);
  assert.equal(getSafeExternalUrl(''), null);
  assert.equal(getSafeExternalUrl('   '), null);
  assert.equal(getSafeExternalUrl(12345), null);
  assert.equal(getSafeExternalUrl('not a valid url'), null);
  assert.equal(getSafeExternalUrl('//evil.example.com/phish'), null);
  assert.equal(getSafeExternalUrl('/internal/path'), null);
  assert.equal(getSafeExternalUrl('java\nscript:alert(1)'), null);
  assert.equal(getSafeExternalUrl('https://example.com/\x00bad'), null);
  assert.equal(getSafeExternalUrl('https://user:pass@example.com/job'), null);
  assert.equal(getSafeExternalUrl('https://token@example.com/job'), null);
});
