// D-28 part B: days on the app page are the person's own days. The time zone is west of UTC and has daylight saving.
import assert from 'node:assert/strict';
import { it } from 'node:test';

process.env.TZ = 'America/Chicago';
const parts = await import('../static/app-parts.js');
const { dayOf, dayRange, groupByDay } = parts;
const mail = date => ({ source: 'mail', date, wholeDay: false });

it('a chosen day starts at local midnight and includes the whole last day, across daylight-saving changes', () => {
  assert.deepEqual(dayRange({ first: '2024-01-31', last: '2024-01-31' }), { from: '2024-01-31T06:00:00.000Z', until: '2024-02-01T06:00:00.000Z' });
  // 23 hours, then 25 hours.
  assert.deepEqual(dayRange({ first: '2024-03-10', last: '2024-03-10' }), { from: '2024-03-10T06:00:00.000Z', until: '2024-03-11T05:00:00.000Z' });
  assert.deepEqual(dayRange({ first: '2024-11-03', last: '2024-11-03' }), { from: '2024-11-03T05:00:00.000Z', until: '2024-11-04T06:00:00.000Z' });
  assert.deepEqual(dayRange({}), {});
});

it('groups by local day, also when a day continues on the next page and across a daylight-saving change', () => {
  const first = [mail('2024-03-11T04:59:00.000Z'), mail('2024-03-10T18:00:00.000Z')];
  const second = [mail('2024-03-10T06:00:00.000Z'), mail('2024-03-10T05:59:00.000Z')];
  const groups = groupByDay([...first, ...second]);
  assert.deepEqual(groups.map(([day, items]) => [day, items.length]), [['2024-03-10', 3], ['2024-03-09', 1]]);
  // A calendar whose first event is an all-day event keeps that day.
  assert.equal(dayOf({ source: 'calendar', date: '2024-03-10T00:00:00.000Z', wholeDay: true }), '2024-03-10');
});

it('days that cannot be asked for get a sentence, and the last possible day needs no end', () => {
  assert.equal(parts.dayProblem({ first: '12026-01-01' }), 'Use a year up to 9999.');
  assert.equal(parts.dayProblem({ last: '275760-09-13' }), 'Use a year up to 9999.');
  assert.equal(parts.dayProblem({ first: '2026-01-02', last: '2026-01-01' }), 'The first day is after the last day.');
  assert.equal(parts.dayProblem({ first: '2026-01-01', last: '2026-01-01' }), undefined);
  assert.equal(parts.dayProblem({}), undefined);
  assert.deepEqual(dayRange({ last: '9999-12-31' }), {});
});
