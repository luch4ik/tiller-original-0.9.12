import test from 'node:test';
import assert from 'node:assert/strict';
import {relativeToolAge, toolTimingLabel} from './toolTiming';
test('tool clocks distinguish activity and completion without invented history dates', () => {
  const item = {id:'tool', type:'mcpToolCall', status:'inProgress', updatedAtMs:1000};
  assert.equal(toolTimingLabel(item, true, 13000), 'Last updated 12s ago');
  assert.equal(toolTimingLabel({...item, completedAtMs:5000, status:'completed'}, true, 65000), 'Finished 1m ago');
  assert.equal(toolTimingLabel({...item, completedAtMs:5000, status:'failed'}, false, 65000), 'Failed 1m ago');
  assert.equal(toolTimingLabel({id:'old',type:'mcpToolCall'}, false, 65000), null);
  assert.equal(relativeToolAge(NaN, 100), null);
  assert.equal(relativeToolAge(1000, 500), '0s ago');
});
