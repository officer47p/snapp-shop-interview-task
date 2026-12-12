import 'dotenv/config';
import { Database } from './infra/database';
import { Prisma } from './generated/prisma/client';

const products: Prisma.ProductCreateInput[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Field Guide PDF',
    type: 'DIGITAL',
    priceMinor: 1200n,
    digitalMetadata: { asset: 'field-guide.pdf' },
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    name: 'Monthly Membership',
    type: 'SUBSCRIPTION',
    priceMinor: 2900n,
    subscriptionDays: 30,
  },
  {
    id: '00000000-0000-4000-8000-000000000003',
    name: 'Desk Notebook',
    type: 'PHYSICAL',
    priceMinor: 1800n,
    stock: 25,
  },
];

async function seed() {
  const db = new Database();
  try {
    for (const product of products) {
      await db.product.upsert({ where: { id: product.id }, create: product, update: {} });
    }
  } finally {
    await db.$disconnect();
  }
}

void seed().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
