// Exercise the shipped browser script without a Firebase connection or a live account.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../assets/js/admin.js'), 'utf8');
const today = new Date().setHours(12, 0, 0, 0);
const book = (sellerId, price) => ({ bookDetails: { sellerId, sellerName: sellerId, price, title: 'Book' } });
const sale = (status, commissionFee, fields = {}) => ({
    status, commissionFee, createdAt: today, amount: 55, basePrice: 50, items: [book('Alice', 50)], ...fields
});

function dashboard(transactions) {
    const elements = { totalCommission: {}, totalTransactions: {}, sellerLeaderboard: {} };
    const ui = { elements };
    const context = vm.createContext({
        transactions, currentUser: {}, userData: {},
        formatCurrency: amount => 'RM ' + amount.toFixed(2),
        showNotification() {},
        document: {
            addEventListener() {},
            getElementById: id => elements[id] || null,
            createElement: () => ({ style: {}, setAttribute() {}, click() {} }),
            body: { appendChild() {}, removeChild() {} }
        },
        database: {
            ref(name) {
                const rows = name === 'transactions' ? transactions : [];
                return { once: async () => ({
                    forEach: visitor => rows.forEach((row, i) => visitor({ key: String(i), val: () => ({ ...row }) })),
                    exists: () => rows.length > 0, numChildren: () => rows.length
                }) };
            }
        },
        window: { open: () => ({ document: { write(html) { ui.report = html; }, close() {} } }) },
        Blob, URL: { createObjectURL(blob) { ui.csv = blob; return 'blob:mock'; }, revokeObjectURL() {} }
    });
    vm.runInContext(script, context);
    vm.runInContext('allTransactions = transactions', context);
    return { api: context, ui };
}

for (const range of ['7', '30', '90', 'all']) {
    test('a failed RM3 fee cannot inflate a completed RM5 sale, range ' + range, () => {
        const { api } = dashboard([sale('completed', 5), sale('failed', 3)]);
        const revenue = api.calculateRevenueTrendWithFilter(range);
        const sales = api.calculateSalesTrendWithFilter(range);
        assert.equal(revenue.data.length, range === 'all' ? 1 : Number(range));
        assert.equal(revenue.data.at(-1), '5.00');
        assert.equal(sales.data.at(-1), 1);
        assert.deepEqual(sales.labels, revenue.labels);
    });
}

test('pending, disputed, returned, refunded and unknown orders earn nothing', () => {
    const statuses = ['payment_held', 'delivered', 'dispute_open', 'warranty_claimed', 'return_sent',
        'return_received', 'failed', 'cancelled', 'refunded', 'auto_refunded', 'unknown', undefined];
    const { api } = dashboard(statuses.map(status => sale(status, 3, { commissionCollected: 8 })));
    assert.ok(api.calculateRevenueTrend().data.every(x => x === '0.00'));
    assert.ok(api.calculateSalesTrend().data.every(x => x === 0));
    assert.equal(api.calculateAllTimeRevenueTrend().data.length, 0);
    assert.equal(api.calculateTopSellers().data[0], 0);
});

test('choose one payout field, respect explicit zero and round each fee to sen', () => {
    const { api } = dashboard([
        sale('completed', 9, { commissionCollected: 0, commissionAmount: 8 }),
        sale('completed', 9, { commissionCollected: 2.006 }),
        sale('completed', 9, { commissionAmount: 3.006 }),
        sale('completed', 1), sale('completed', undefined), sale('completed', NaN)
    ]);
    assert.equal(api.calculateRevenueTrend().data.at(-1), '6.02');
    assert.equal(api.calculateAllTimeSalesTrend().data[0], 6);
});

test('old sales stay out of the last seven days and months sort chronologically', () => {
    const earlier = new Date(today);
    earlier.setMonth(earlier.getMonth() - 2, 1);
    const { api } = dashboard([sale('completed', 5), sale('completed', 1, { createdAt: earlier.getTime() })]);
    assert.deepEqual(Array.from(api.calculateAllTimeRevenueTrend().data), ['1.00', '5.00']);
    assert.equal(api.calculateRevenueTrend().data.reduce((n, x) => n + Number(x), 0), 5);
});

test('initial and refreshed totals track status changes and preserve the attempt count', async () => {
    const { api, ui } = dashboard([sale('completed', 5), sale('failed', 3)]);
    await api.loadStats();
    assert.equal(ui.elements.totalCommission.textContent, 'RM 5.00');
    assert.equal(ui.elements.totalTransactions.textContent, 2);
    vm.runInContext("allTransactions[0].status = 'refunded'", api);
    api.refreshDashboardStats();
    assert.equal(ui.elements.totalCommission.textContent, 'RM 0.00');
    assert.equal(ui.elements.totalTransactions.textContent, 2);
});

test('CSV retains failed attempts but exports zero earned commission for them', async () => {
    const { api, ui } = dashboard([sale('completed', 5), sale('failed', 3)]);
    api.exportTransactionsToCSV();
    const rows = (await ui.csv.text()).split('\n');
    assert.equal(rows.length, 3);
    assert.match(rows[1], /,5\.00,55\.00,completed,/);
    assert.match(rows[2], /,0\.00,55\.00,failed,/);
});

test('seller views and printed report exclude failed sales and split a multi-seller order', async () => {
    const { api, ui } = dashboard([
        sale('completed', 5, { items: [book('Alice', 30), book('Bob', 20)] }),
        sale('failed', 3, { amount: 33, items: [book('Carol', 30)] })
    ]);
    assert.deepEqual(Array.from(api.calculateTopSellers().data), [30, 20]);
    assert.deepEqual(Array.from(api.calculateTopSellersWithFilter('7').data), [30, 20]);
    await api.loadSellerLeaderboard();
    assert.match(ui.elements.sellerLeaderboard.innerHTML, /Bob/);
    assert.doesNotMatch(ui.elements.sellerLeaderboard.innerHTML, /Carol/);
    api.printDashboardReport();
    assert.match(ui.report, /RM 5\.00<\/div>\s*<div class="stat-label">Commission Earned/);
    assert.match(ui.report, /RM 55\.00<\/div>\s*<div class="stat-label">Gross Completed Sales/);
    assert.doesNotMatch(ui.report, /Carol/);
    assert.match(ui.report, /<td>failed<\/td>/);
});

test('the presentation dataset reports only completed sales and their earned fees', async () => {
    const sample = require('../config/presentation-dummy-data.json');
    const transactions = Object.values(sample.transactions);
    const { api, ui } = dashboard(transactions);
    await api.loadStats();
    assert.equal(ui.elements.totalTransactions.textContent, 23);
    assert.equal(ui.elements.totalCommission.textContent, 'RM 5.89');
    const monthly = api.calculateAllTimeRevenueTrend().data;
    assert.equal(monthly.reduce((total, amount) => total + Math.round(Number(amount) * 100), 0), 589);
    assert.equal(api.calculateAllTimeSalesTrend().data.reduce((sum, count) => sum + count, 0), 20);
});
