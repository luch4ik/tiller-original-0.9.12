import test from 'node:test';
import assert from 'node:assert/strict';
import {NO_CAPABILITIES,parseCapabilities} from './capabilities';
test('unknown or malformed capabilities fail closed',()=>{
  assert.deepEqual(parseCapabilities(null),NO_CAPABILITIES);
  assert.equal(parseCapabilities({owner:'true',shell:1}).owner,false);
  assert.equal(parseCapabilities({devices:true}).devices,true);
});
