const { test } = require('node:test');
const assert = require('node:assert/strict');
const { changes } = require('./labels.cjs');

test('issues keep manual labels and leave triage when classified', () => {
    const labels = [{ name: 'blocked' }, { name: 'needs-triage' }];
    assert.deepEqual(changes({ title: 'fix(ios, engine): reconnect', labels }, false), {
        add: ['bug', 'ios', 'engine'], remove: ['needs-triage'],
    });
    assert.deepEqual(changes({ title: 'Crash', labels: [{ name: 'bug' }] }, false), {
        add: [], remove: [],
    });
    assert.deepEqual(changes({ title: 'Unknown', labels: [] }, false).add, ['needs-triage']);
    assert.deepEqual(changes({ title: 'feat(desktop): search', labels: [] }, false).add,
        ['enhancement', 'desktop']);
});

test('PRs retain release categories and replace obsolete sizes', () => {
    const pr = { title: 'feat(tui)!: search', labels: [{ name: 'size:XS' }], additions: 8, deletions: 2 };
    assert.deepEqual(changes(pr, true), {
        add: ['feature', 'tui', 'breaking', 'size:S'], remove: ['size:XS'],
    });
    for (const [lines, size] of [[0, 'XS'], [50, 'M'], [200, 'L'], [500, 'XL'], [1000, 'XXL']]) {
        assert.deepEqual(changes({ ...pr, title: 'Update', additions: lines, deletions: 0, labels: [] }, true).add,
            ['size:' + size]);
    }
});
