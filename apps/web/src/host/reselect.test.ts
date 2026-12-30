import { expect, it, vi } from 'vitest';
import { onReselect, reselectNote } from './reselect.ts';

it('a reselect reaches the listeners of that note only, and an unsubscribed listener is not called', () => {
  const one = vi.fn();
  const two = vi.fn();
  const other = vi.fn();
  const stopOne = onReselect('n1', one);
  const stopTwo = onReselect('n1', two);
  const stopOther = onReselect('n2', other);
  reselectNote('n1');
  expect([one.mock.calls.length, two.mock.calls.length, other.mock.calls.length]).toEqual([1, 1, 0]);
  stopOne();
  reselectNote('n1');
  expect([one.mock.calls.length, two.mock.calls.length]).toEqual([1, 2]);
  stopTwo();
  stopOther();
  reselectNote('n1');
  reselectNote('n2');
  expect([one.mock.calls.length, two.mock.calls.length, other.mock.calls.length]).toEqual([1, 2, 0]);
});
