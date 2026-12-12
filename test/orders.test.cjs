require('reflect-metadata');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { after, before, test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { Database } = require('../dist/infra/database');
const { ProcessJobs } = require('../dist/processing/process-jobs');

const databaseName = process.env.DATABASE_URL && new URL(process.env.DATABASE_URL).pathname;
if (!databaseName?.endsWith('_test') || !process.env.RABBITMQ_URL || !process.env.REDIS_URL) {
  throw new Error('Configure the isolated services using .env.test.example before running tests');
}

const processes = [];
const db = new Database();
const jobs = new ProcessJobs(db);
const port = Number(process.env.TEST_API_PORT ?? 3901);
const base = `http://127.0.0.1:${port}`;
let digital;
let subscription;

function start(entry, env = {}) {
  const child = spawn(process.execPath, [`dist/${entry}.js`], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const processInfo = { child, entry, logs: '' };
  const append = (buffer) => { processInfo.logs = (processInfo.logs + buffer.toString()).slice(-8000); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  processes.push(processInfo);
}

async function stop({ child }) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const kill = setTimeout(() => child.kill('SIGKILL'), 8_000);
  try {
    await exited;
  } finally {
    clearTimeout(kill);
  }
}

async function waitFor(description, check) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  const logs = processes.map(({ entry, logs }) => `\n--- ${entry} ---\n${logs}`).join('');
  throw new Error(`Timed out waiting for ${description}${logs}`, { cause: lastError });
}

async function request(path, { method = 'GET', body, key, url = base } = {}) {
  const response = await fetch(url + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(key ? { 'idempotency-key': key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(4_000),
  });
  return { status: response.status, data: await response.json() };
}

function submit(body, key = randomUUID(), url = base) {
  return request('/orders', { method: 'POST', body, key, url });
}

function orderInput(items, overrides = {}) {
  return {
    customerId: randomUUID(),
    paymentReference: 'OK',
    items: items.map((product) => ({ productId: product.id, quantity: 1 })),
    ...overrides,
  };
}

function orderStatus(id, expected) {
  return waitFor(`order ${id} to reach ${expected}`, async () => {
    const { data } = await request(`/orders/${id}`);
    return data.status === expected ? data : undefined;
  });
}

async function orderEvents(id) {
  const result = await request(`/orders/${id}/events?limit=100`);
  assert.equal(result.status, 200);
  return result.data.data;
}

before(async () => {
  digital = await db.product.create({ data: { name: 'Test digital', type: 'DIGITAL', priceMinor: 1200n } });
  subscription = await db.product.create({
    data: { name: 'Test subscription', type: 'SUBSCRIPTION', priceMinor: 2900n, subscriptionDays: 30 },
  });
  start('main', { PORT: String(port) });
  await waitFor('API readiness', async () => (await request('/health/ready')).status === 200);
});

after(async () => {
  await Promise.all(processes.map(stop));
  await db.$disconnect();
});

test('one order per idempotency key, durable pending work, and duplicate-safe fulfillment', async () => {
  const body = orderInput([digital, subscription]);
  const key = randomUUID();
  const invalid = await submit({ ...body, items: [{ ...body.items[0], unitPriceMinor: 1 }] });
  assert.equal(invalid.status, 400);

  const submissions = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    submit(index % 2 ? { ...body, items: [...body.items].reverse() } : body, key)));
  const { id } = submissions[0].data;
  for (const result of submissions) {
    assert.equal(result.status, 202, JSON.stringify(result.data));
    assert.deepEqual(result.data, { id, status: 'PENDING_PAYMENT' });
  }
  assert.equal((await submit({ ...body, paymentReference: 'FAIL' }, key)).status, 409);
  assert.equal(await db.outbox.count({ where: { orderId: id } }), 1);

  const cancelled = await submit(orderInput([digital]));
  assert.equal(cancelled.status, 202);
  const cancel = await request(`/orders/${cancelled.data.id}/cancel`, { method: 'POST' });
  assert.equal(cancel.status, 200);

  const extension = await submit(orderInput([subscription], { customerId: body.customerId }));
  assert.equal(extension.status, 202);

  start('worker');
  start('worker', { REDIS_URL: 'redis://127.0.0.1:1' });
  const order = await orderStatus(id, 'COMPLETED');
  await orderStatus(extension.data.id, 'COMPLETED');
  assert.equal(order.totalMinor, '4100');
  assert.equal(order.payment.amountMinor, '4100');
  assert.equal(order.items.filter((item) => item.digitalGrant).length, 1);

  const subscriptionKey = { customerId: body.customerId, productId: subscription.id };
  const entitlement = await db.subscription.findUniqueOrThrow({ where: { customerId_productId: subscriptionKey } });
  const daysUntilExpiry = (entitlement.expiresAt.getTime() - Date.now()) / 86_400_000;
  assert.ok(daysUntilExpiry > 59.9 && daysUntilExpiry <= 60.1);

  // Replay committed jobs through the same handler RabbitMQ uses after a lost ack.
  const deliveries = await db.outbox.findMany({ where: { orderId: id } });
  await Promise.all(deliveries.flatMap((delivery) => [jobs.run(delivery), jobs.run(delivery)]));
  const events = await orderEvents(id);
  assert.equal(events.filter(({ type }) => type === 'PAYMENT_SUCCEEDED').length, 1);
  assert.equal(events.filter(({ type }) => type === 'ITEM_SUCCEEDED').length, 2);
  assert.equal(events.filter(({ type }) => type === 'ORDER_COMPLETED').length, 1);
  assert.equal((await db.subscription.findUniqueOrThrow({
    where: { customerId_productId: subscriptionKey },
  })).expiresAt.getTime(), entitlement.expiresAt.getTime());

  await jobs.run({ orderId: cancelled.data.id, kind: 'PAYMENT', itemId: null, attempt: 1 });
  const cancelledOrder = await orderStatus(cancelled.data.id, 'CANCELLED');
  assert.equal(cancelledOrder.payment.chargedAt, null);
  assert.equal(cancelledOrder.items[0].status, 'CANCELLED');
  assert.equal((await request(`/orders/${id}/cancel`, { method: 'POST' })).status, 409);

  const page = await request(`/orders?customerId=${body.customerId}&status=COMPLETED&limit=1`);
  assert.equal(page.data.data.length, 1);
  const next = await request(`/orders?customerId=${body.customerId}&status=COMPLETED&after=${page.data.nextCursor}`);
  assert.equal(next.data.data.length, 1);
  assert.notEqual(page.data.data[0].id, next.data.data[0].id);
});

test('last-unit contention preserves stock and successful items, and a retry is claimed once', async () => {
  const physical = await db.product.create({
    data: { name: 'Test stock', type: 'PHYSICAL', priceMinor: 1800n, stock: 1 },
  });

  const replies = await Promise.all(Array.from({ length: 8 }, () => submit(orderInput([digital, physical]))));
  for (const result of replies) assert.equal(result.status, 202, JSON.stringify(result.data));
  const orders = await Promise.all(replies.map(({ data: { id } }) =>
    waitFor(`order ${id} to finish`, async () => {
      const { data } = await request(`/orders/${id}`);
      return ['COMPLETED', 'FULFILLMENT_FAILED'].includes(data.status) ? data : undefined;
    })));
  assert.equal(orders.filter(({ status }) => status === 'COMPLETED').length, 1);
  assert.equal((await db.product.findUniqueOrThrow({ where: { id: physical.id } })).stock, 0);
  assert.equal(await db.shipment.count({ where: { item: { productId: physical.id } } }), 1);

  const failed = orders.find(({ status }) => status === 'FULFILLMENT_FAILED');
  const physicalItem = failed.items.find(({ type }) => type === 'PHYSICAL');
  const digitalItem = failed.items.find(({ type }) => type === 'DIGITAL');
  assert.equal(physicalItem.failureCode, 'OUT_OF_STOCK');
  assert.equal(digitalItem.status, 'COMPLETED');
  assert.equal(failed.payment.status, 'SUCCEEDED');

  await db.product.update({ where: { id: physical.id }, data: { stock: 1 } });
  const retryUrl = `/orders/${failed.id}/items/${physicalItem.id}/retry`;
  const retries = await Promise.all(Array.from({ length: 4 }, () => request(retryUrl, { method: 'POST' })));
  assert.deepEqual(retries.map(({ status }) => status).sort(), [202, 409, 409, 409]);

  await jobs.run({ orderId: failed.id, itemId: physicalItem.id, kind: 'PHYSICAL', attempt: 1 });
  const repaired = await orderStatus(failed.id, 'COMPLETED');
  assert.equal(repaired.payment.chargedAt, failed.payment.chargedAt);
  assert.deepEqual(repaired.items.find(({ type }) => type === 'DIGITAL').digitalGrant, digitalItem.digitalGrant);
  assert.equal((await db.product.findUniqueOrThrow({ where: { id: physical.id } })).stock, 0);
  assert.equal(await db.shipment.count({ where: { item: { productId: physical.id } } }), 2);
  const attempts = (await orderEvents(failed.id))
    .filter(({ type, itemId }) => type === 'ITEM_STARTED' && itemId === physicalItem.id)
    .map(({ details }) => details.attempt);
  assert.deepEqual(attempts, [1, 2]);
});

test('payment timeouts are bounded and a new reference can recover a failed order with Redis unavailable', async () => {
  const fallbackBase = `http://127.0.0.1:${port + 1}`;
  start('main', { PORT: String(port + 1), REDIS_URL: 'redis://127.0.0.1:1' });
  await waitFor('API readiness without Redis', async () =>
    (await request('/health/ready', { url: fallbackBase })).status === 200);

  const timeout = await submit(orderInput([digital], { paymentReference: 'TIMEOUT' }), randomUUID(), fallbackBase);
  const decline = await submit(orderInput([digital], { paymentReference: 'FAIL' }));
  assert.equal(timeout.status, 202);
  assert.equal(decline.status, 202);
  const declined = await orderStatus(decline.data.id, 'PAYMENT_FAILED');
  assert.equal(declined.payment.failureCode, 'DECLINED');
  assert.equal(declined.payment.attempt, 1);

  const failed = await orderStatus(timeout.data.id, 'PAYMENT_FAILED');
  assert.equal(failed.payment.timeouts, 3);
  assert.equal(failed.payment.chargedAt, null);
  assert.equal(failed.items[0].digitalGrant, null);
  const events = await orderEvents(failed.id);
  assert.equal(events.filter(({ type }) => type === 'PAYMENT_TIMED_OUT').length, 3);
  assert.equal(events.filter(({ type }) => type === 'RETRY_SCHEDULED').length, 2);
  assert.ok(events.every(({ type }) => type !== 'ITEM_STARTED'));

  const retry = await request(`/orders/${failed.id}/retry`, {
    method: 'POST', body: { paymentReference: 'OK-RETRY' },
  });
  assert.equal(retry.status, 202, JSON.stringify(retry.data));
  const recovered = await orderStatus(failed.id, 'COMPLETED');
  assert.equal(recovered.payment.attempt, 4);
  assert.equal(recovered.payment.status, 'SUCCEEDED');
  assert.equal((await orderEvents(failed.id)).filter(({ type }) => type === 'PAYMENT_SUCCEEDED').length, 1);
});
