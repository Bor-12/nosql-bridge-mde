const dataset = process.env.BRIDGE_DATASET;
const largeCount = Number(process.env.BRIDGE_LARGE_COUNT);
const trimLarge = process.env.BRIDGE_TRIM_LARGE === '1';

if (!['all', 'small', 'large', 'errors'].includes(dataset) ||
    !Number.isInteger(largeCount) || largeCount < 1 || largeCount > 1000000) {
    throw new Error('Select a valid dataset and a large count between 1 and 1000000.');
}
const legacy = ['products', 'products_small', 'products_large', 'products_errors'];
if (db.getSiblingDB('shop').getCollectionNames().some(name => legacy.includes(name))) {
    throw new Error('Back up and migrate the legacy shop datasets before loading the three databases.');
}

const smallCount = 12;
const batchSize = 1000;
function product(id, n) {
    return {
        _id: id,
        name: 'Product ' + n,
        price: n + '.50',
        stock: String(n * 2),
        available: n % 2 === 0,
        tags: ['fixture', n % 2 === 0 ? 'even' : 'odd'],
        details: { aisle: n % 5, fragile: n % 3 === 0 },
        rating: (n % 5) + 0.5
    };
}

function restoreFixtures(collection, rows, fixture, legacyIdentity) {
    collection.bulkWrite(rows.map(({ _id, ...fields }) => {
        const owned = { fixture };
        // An occupied ID without a matching owner fails the upsert instead of overwriting it.
        const owner = legacyIdentity
            ? { $or: [owned, { fixture: { $exists: false }, ...legacyIdentity(fields, _id) }] }
            : owned;
        return {
            updateOne: { filter: { _id, ...owner }, update: { $set: { ...fields, fixture } }, upsert: true }
        };
    }));
}

if (dataset === 'all' || dataset === 'small') {
    const collection = db.getSiblingDB('bridge_small').getCollection('products');
    const rows = Array.from({ length: smallCount }, (_, i) => product('floci-demo-' + (i + 1), i + 1));
    restoreFixtures(collection, rows, 'bridge-products-small-v1', ({ name, price, stock }, id) => ({
        name, price, stock: id === 'floci-demo-1' ? { $in: [stock, '27'] } : stock
    }));
    print('bridge_small.products: ' + collection.countDocuments());
}

if (dataset === 'all' || dataset === 'large') {
    const collection = db.getSiblingDB('bridge_large').getCollection('products');
    const fixture = 'bridge-products-large-v1';
    const surplus = { fixture, fixtureIndex: { $gt: largeCount } };
    if (collection.countDocuments(surplus) && !trimLarge) {
        throw new Error('The large dataset already contains more generated documents. Use -TrimLarge to remove only the excess generated rows.');
    }
    for (let first = 1; first <= largeCount; first += batchSize) {
        const rows = Array.from({ length: Math.min(batchSize, largeCount - first + 1) }, (_, i) => {
            const n = first + i;
            return { ...product('large-' + String(n).padStart(7, '0'), n), fixtureIndex: n };
        });
        restoreFixtures(collection, rows, fixture);
    }
    if (trimLarge) collection.deleteMany(surplus);
    print('bridge_large.products: ' + collection.countDocuments());
}

if (dataset === 'all' || dataset === 'errors') {
    const collection = db.getSiblingDB('bridge_errors').getCollection('products');
    const cases = [
        { _id: 'error-01-invalid-decimal', name: 'Invalid decimal', targetId: 'error-decimal', price: 'not-a-number', stock: '2' },
        { _id: 'error-02-invalid-integer', name: 'Invalid integer', targetId: 'error-integer', price: '12.50', stock: 'two' },
        { _id: 'error-03-fraction', name: 'Fractional stock', targetId: 'error-fraction', price: '12.50', stock: Decimal128('2.5') },
        { _id: 'error-04-overflow', name: 'Integer overflow', targetId: 'error-overflow', price: '12.50', stock: '9223372036854775808' },
        { _id: 'error-05-unsupported-type', name: 'Boolean stock', targetId: 'error-type', price: '12.50', stock: true },
        { _id: 'error-06-empty-key', name: 'Empty target key', targetId: '', price: '12.50', stock: '2' }
    ];
    restoreFixtures(collection, cases, 'bridge-products-errors-v1', fields => fields);
    print('bridge_errors.products: ' + collection.countDocuments());
}
