/**
 * Shared Prisma Client singleton, backed by a pg connection pool via the
 * PrismaPg driver adapter. Exported as a single instance (rather than
 * constructed per-file) so the whole app reuses one connection pool
 * instead of exhausting the database with a new pool per import.
 */
const { PrismaClient } = require(".prisma/client");
const { PrismaPg } = require("@prisma/adapter-pg");
const pg = require("pg");

// Load env
require("dotenv").config({ quiet: true });

const connectionString = process.env.DATABASE_URL;

const pool = new pg.Pool({ connectionString });
const adapter = new PrismaPg(pool);

// Sale money is stored as exact decimals. Prisma returns those as Decimal
// objects, which add up as text and reach the frontend as strings, so every
// read hands back plain numbers instead. Any new decimal sale column belongs
// here. Aggregates (`_sum`) are not covered: wrap those in Number().
const DECIMAL_FIELDS = {
  transaction: ["totalAmount", "amountTendered", "changeGiven"],
  transactionItem: ["unitPrice", "subtotal", "costPrice", "catalogPrice"],
  creditPayment: ["amount"],
  return: ["refundAmount", "cashRefundAmount"],
  returnItem: ["refundAmount"],
};

const asNumber = (field) => ({
  needs: { [field]: true },
  compute: (row) => (row[field] == null ? null : Number(row[field])),
});

const prisma = new PrismaClient({ adapter }).$extends({
  result: Object.fromEntries(
    Object.entries(DECIMAL_FIELDS).map(([model, fields]) => [
      model,
      Object.fromEntries(fields.map((field) => [field, asNumber(field)])),
    ])
  ),
});

module.exports = prisma;