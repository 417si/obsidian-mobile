const assert = require('assert');
const { merge3 } = require('../shared/merge3.js');
const j = a => a.join('\n');
const base = j(['# t', 'a', 'b', 'c', 'd', 'e']);
// different lines on each side merge cleanly
let r = merge3(base, j(['# t', 'A', 'b', 'c', 'd', 'e']), j(['# t', 'a', 'b', 'c', 'D', 'e']));
assert.deepStrictEqual(r, { text: j(['# t', 'A', 'b', 'c', 'D', 'e']), conflicts: 0 });
// neighbouring lines too
r = merge3(base, j(['# t', 'a', 'B', 'c', 'd', 'e']), j(['# t', 'a', 'b', 'C', 'd', 'e']));
assert.deepStrictEqual(r, { text: j(['# t', 'a', 'B', 'C', 'd', 'e']), conflicts: 0 });
// both add lines at the end / in different places
r = merge3(base, base + '\nmac line', j(['# t', 'phone', 'a', 'b', 'c', 'd', 'e']));
assert.deepStrictEqual(r, { text: j(['# t', 'phone', 'a', 'b', 'c', 'd', 'e', 'mac line']), conflicts: 0 });
// a checkbox ticked on the phone while the Mac keeps typing below it
const b2 = j(['- [ ] one', '- [ ] two', '', 'notes']);
r = merge3(b2, j(['- [ ] one', '- [ ] two', '', 'notes', 'more notes']), j(['- [x] one', '- [ ] two', '', 'notes']));
assert.deepStrictEqual(r, { text: j(['- [x] one', '- [ ] two', '', 'notes', 'more notes']), conflicts: 0 });
// same line changed differently: mine wins, reported
r = merge3(base, j(['# t', 'MINE', 'b', 'c', 'd', 'e']), j(['# t', 'THEIRS', 'b', 'c', 'd', 'e']));
assert.deepStrictEqual(r, { text: j(['# t', 'MINE', 'b', 'c', 'd', 'e']), conflicts: 1 });
// same change on both sides is not a conflict
r = merge3(base, j(['# t', 'X', 'b', 'c', 'd', 'e']), j(['# t', 'X', 'b', 'c', 'd', 'e']));
assert.strictEqual(r.conflicts, 0);
// deletions on one side, edit elsewhere on the other
r = merge3(base, j(['# t', 'a', 'd', 'e']), j(['# t', 'a', 'b', 'c', 'd', 'E']));
assert.deepStrictEqual(r, { text: j(['# t', 'a', 'd', 'E']), conflicts: 0 });
// both insert at the same spot: mine wins that spot
r = merge3(j(['a', 'b']), j(['a', 'm', 'b']), j(['a', 't', 'b']));
assert.deepStrictEqual(r, { text: j(['a', 'm', 'b']), conflicts: 1 });
console.log('all merge tests passed');
