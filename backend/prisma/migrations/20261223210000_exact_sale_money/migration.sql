-- Sale money becomes exact: amounts to 2 decimals, per-unit prices to 6 (a price
-- per piece can come from dividing a pack price). Rounding on the way repairs
-- values such as 999.9996 that floating point left behind.

-- AlterTable
ALTER TABLE "CreditPayment" ALTER COLUMN "amount" SET DATA TYPE DECIMAL(16,2) USING round("amount"::numeric, 2);

-- AlterTable
ALTER TABLE "Return" ALTER COLUMN "refundAmount" SET DATA TYPE DECIMAL(16,2) USING round("refundAmount"::numeric, 2),
ALTER COLUMN "cashRefundAmount" SET DATA TYPE DECIMAL(16,2) USING round("cashRefundAmount"::numeric, 2);

-- AlterTable
ALTER TABLE "ReturnItem" ALTER COLUMN "refundAmount" SET DATA TYPE DECIMAL(16,2) USING round("refundAmount"::numeric, 2);

-- AlterTable
ALTER TABLE "Transaction" ALTER COLUMN "totalAmount" SET DATA TYPE DECIMAL(16,2) USING round("totalAmount"::numeric, 2),
ALTER COLUMN "amountTendered" SET DATA TYPE DECIMAL(16,2) USING round("amountTendered"::numeric, 2),
ALTER COLUMN "changeGiven" SET DATA TYPE DECIMAL(16,2) USING round("changeGiven"::numeric, 2);

-- AlterTable
ALTER TABLE "TransactionItem" ALTER COLUMN "unitPrice" SET DATA TYPE DECIMAL(18,6) USING round("unitPrice"::numeric, 6),
ALTER COLUMN "subtotal" SET DATA TYPE DECIMAL(16,2) USING round("subtotal"::numeric, 2),
ALTER COLUMN "costPrice" SET DATA TYPE DECIMAL(18,6) USING round("costPrice"::numeric, 6),
ALTER COLUMN "catalogPrice" SET DATA TYPE DECIMAL(18,6) USING round("catalogPrice"::numeric, 6);
