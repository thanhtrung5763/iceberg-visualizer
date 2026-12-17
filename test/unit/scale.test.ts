import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatBytes, formatCount, formatTime, linear, linearBins, log2Bins, niceDomain, niceStep, niceTicks, timeLabel, timeTicks } from '../../src/webview/svg/scale';

describe('linear scale', () => {
  it('maps and inverts', () => {
    const s = linear([0, 10], [100, 200]);
    assert.equal(s(5), 150);
    assert.equal(s.invert(175), 7.5);
    const flipped = linear([0, 1], [50, 0]);
    assert.equal(flipped(1), 0);
  });
  it('maps a zero-width domain to the middle', () => {
    assert.equal(linear([3, 3], [0, 100])(3), 50);
  });
});

describe('niceTicks', () => {
  it('uses 1/2/5 steps', () => {
    assert.deepEqual(niceTicks(0, 100, 5), [0, 20, 40, 60, 80, 100]);
    assert.deepEqual(niceTicks(0, 1, 5), [0, 0.2, 0.4, 0.6, 0.8, 1]);
    assert.deepEqual(niceTicks(0, 9, 3), [0, 5]);
    assert.equal(niceStep(1000, 10), 100);
    assert.equal(niceStep(7, 2), 5);
  });
  it('keeps ticks inside the range and avoids float noise', () => {
    assert.deepEqual(niceTicks(0.1, 0.35, 5), [0.1, 0.15, 0.2, 0.25, 0.3, 0.35]);
    assert.deepEqual(niceTicks(-7, 13, 4), [-5, 0, 5, 10]);
  });
  it('handles degenerate input', () => {
    assert.deepEqual(niceTicks(5, 5), [5]);
    assert.deepEqual(niceTicks(10, 0, 2), [0, 5, 10]);
    assert.deepEqual(niceTicks(NaN, 1), []);
  });
  it('niceDomain widens to the step', () => {
    assert.deepEqual(niceDomain(3, 97, 5), [0, 100]);
    assert.deepEqual(niceDomain(0, 0), [0, 1]);
    assert.deepEqual(niceDomain(5, 5), [0, 10]);
  });
  it('byte mode uses powers of two', () => {
    const G = 1024 ** 3;
    assert.deepEqual(niceTicks(0, 93 * G, 4, true), [0, 32 * G, 64 * G]);
    assert.equal(niceStep(3000, 1, true), 4096);
  });
});

describe('time ticks', () => {
  const t = (s: string) => Date.parse(s + 'Z');
  it('picks seconds for short spans', () => {
    const ticks = timeTicks(t('2024-03-05T12:00:03'), t('2024-03-05T12:00:28'), 5, true);
    assert.deepEqual(ticks.map((x) => x.label), ['12:00:05', '12:00:10', '12:00:15', '12:00:20', '12:00:25']);
  });
  it('picks hours and labels midnight with the date', () => {
    const ticks = timeTicks(t('2024-03-05T20:00:00'), t('2024-03-06T04:00:00'), 4, true);
    assert.deepEqual(ticks.map((x) => x.label), ['20:00', '22:00', 'Mar 6', '02:00', '04:00']);
  });
  it('picks days, months and years', () => {
    assert.deepEqual(timeTicks(t('2024-03-01T05:00:00'), t('2024-03-05T00:00:00'), 6, true).map((x) => x.label), ['Mar 2', 'Mar 3', 'Mar 4', 'Mar 5']);
    assert.deepEqual(timeTicks(t('2024-01-15T00:00:00'), t('2024-07-01T00:00:00'), 3, true).map((x) => x.label), ['Mar 2024', 'May 2024', 'Jul 2024']);
    assert.deepEqual(timeTicks(t('2019-06-01T00:00:00'), t('2024-06-01T00:00:00'), 3, true).map((x) => x.label), ['2020', '2022', '2024']);
  });
  it('ticks are within range and increasing', () => {
    const a = t('2023-11-03T07:13:00'), b = t('2024-02-20T18:00:00');
    const ticks = timeTicks(a, b, 8, true);
    assert.ok(ticks.length >= 2 && ticks.length <= 8);
    for (let i = 0; i < ticks.length; i++) {
      assert.ok(ticks[i].value >= a && ticks[i].value <= b);
      if (i) assert.ok(ticks[i].value > ticks[i - 1].value);
    }
  });
  it('handles sub-second and zero spans', () => {
    const a = t('2024-03-05T12:00:00');
    const ticks = timeTicks(a, a + 800, 4, true);
    assert.equal(ticks[0].label, '12:00:00.000');
    assert.equal(timeTicks(a, a, 5, true).length, 1);
  });
  it('formats timestamps', () => {
    assert.equal(formatTime(t('2024-03-05T01:02:03'), true), '2024-03-05 01:02:03');
    assert.equal(formatTime(t('2024-03-05T01:02:03') + 45, true), '2024-03-05 01:02:03.045');
    assert.equal(timeLabel(t('2025-01-01T00:00:00'), 'mo', true), '2025');
  });
});

describe('number formatting', () => {
  it('formatBytes uses 1024 and one decimal below 10', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(10 * 1024), '10 KB');
    assert.equal(formatBytes(128 * 1024 * 1024), '128 MB');
    assert.equal(formatBytes(3 * 1024 ** 3), '3.0 GB');
    assert.equal(formatBytes(2.5 * 1024 ** 4), '2.5 TB');
    assert.equal(formatBytes(1024 * 1024 - 1), '1.0 MB');
    assert.equal(formatBytes(-2048), '-2.0 KB');
  });
  it('formatCount abbreviates', () => {
    assert.equal(formatCount(999), '999');
    assert.equal(formatCount(1234), '1.2k');
    assert.equal(formatCount(34_500), '35k');
    assert.equal(formatCount(3_400_000), '3.4M');
    assert.equal(formatCount(2e9), '2.0B');
    assert.equal(formatCount(999_999), '1.0M');
    assert.equal(formatCount(0.125), '0.13');
    assert.equal(formatCount(-1500), '-1.5k');
  });
});

describe('bins', () => {
  it('log2Bins groups by powers of two, including empty bins', () => {
    const bins = log2Bins([1, 3, 4, 7, 8, 100]);
    assert.deepEqual(bins.map((b) => [b.lo, b.hi, b.count]), [[1, 2, 1], [2, 4, 1], [4, 8, 2], [8, 16, 1], [16, 32, 0], [32, 64, 0], [64, 128, 1]]);
  });
  it('log2Bins puts exact powers in the upper bin and zeros in a leading bin', () => {
    const bins = log2Bins([0, 1024, 2047, 2048]);
    assert.deepEqual(bins.map((b) => [b.lo, b.hi, b.count]), [[0, 1, 1], [1024, 2048, 2], [2048, 4096, 1]]);
    assert.deepEqual(log2Bins([]), []);
  });
  it('linearBins covers every value', () => {
    const vs = [0, 1, 2, 9.5, 10, 37];
    const bins = linearBins(vs, 4);
    assert.equal(bins.reduce((s, b) => s + b.count, 0), vs.length);
    assert.equal(bins[0].lo, 0);
    assert.ok(bins[bins.length - 1].hi > 37);
  });
});
