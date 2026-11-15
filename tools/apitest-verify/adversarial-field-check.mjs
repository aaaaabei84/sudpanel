import assert from 'node:assert/strict'
import { walkFieldChecks } from '../../frontend/src/lib/walkthrough-check.ts'
const state = (expected, text) => walkFieldChecks(`x=${expected}`, text)[0].status
assert.equal(state('1', '{"x":1}'), 'MATCH')
assert.equal(state('1', '{"x":2}'), 'MISMATCH')
assert.equal(state('1', Array(5000).fill('{"x":1}').join('\n')+'\n{"x":2}'), 'UNKNOWN')
assert.equal(state('1', '{"x":2,"x":1}'), 'UNKNOWN')
assert.equal(state('1', '{"x":2,"\\u0078":1}'), 'UNKNOWN')
assert.equal(state('0.20000000000000001', '{"x":0.2}'), 'UNKNOWN')
assert.equal(state('9007199254740993', '{"x":9007199254740992}'), 'UNKNOWN')
assert.equal(state('"0.2"', '{"x":"0.2"}'), 'MATCH')
assert.equal(state('true', '{"x":true,"nested":{"x":false}}'), 'MATCH')
console.log('adversarial field checks: 9/9')
