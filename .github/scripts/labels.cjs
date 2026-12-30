const types = {
    feat: 'feature', fix: 'fix', perf: 'performance', refactor: 'refactor',
    docs: 'documentation', test: 'test', chore: 'chore', ci: 'ci', build: 'build',
};
const areas = new Set(['desktop', 'engine', 'ios', 'tui', 'cli', 'mcp', 'workspace', 'sandbox', 'mobile']);
const sizes = ['XS', 'S', 'M', 'L', 'XL', 'XXL'].map(size => 'size:' + size);

function changes(item, isPr) {
    const current = item.labels.map(label => label.name);
    const match = item.title.trim().toLowerCase().match(/^([a-z]+)(?:\(([^)]*)\))?(!)?:/);
    const type = match?.[1];
    const wanted = new Set();
    if (Object.hasOwn(types, type)) {
        const issueType = { feat: 'enhancement', fix: 'bug' }[type];
        wanted.add((!isPr && issueType) || types[type]);
    }
    for (const scope of match?.[2]?.split(',') ?? []) {
        if (areas.has(scope.trim())) wanted.add(scope.trim());
    }
    const managed = new Set();
    if (isPr) {
        if (match?.[3]) wanted.add('breaking');
        const lines = item.additions + item.deletions;
        wanted.add(sizes[[10, 50, 200, 500, 1000, Infinity].findIndex(limit => lines < limit)]);
        for (const label of sizes) managed.add(label);
    } else {
        const known = [...Object.values(types), 'bug', 'enhancement'];
        if (![...current, ...wanted].some(label => known.includes(label))) {
            wanted.add('needs-triage');
        }
        managed.add('needs-triage');
    }
    return {
        add: [...wanted].filter(label => !current.includes(label)),
        remove: current.filter(label => managed.has(label) && !wanted.has(label)),
    };
}

module.exports = { changes };
