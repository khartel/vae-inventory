-- AlterTable
ALTER TABLE "Business" ADD COLUMN "timezone" TEXT;

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN "clientRequestId" TEXT,
ADD COLUMN "requestHash" TEXT;

-- AlterTable
ALTER TABLE "Return" ADD COLUMN "cashRefundAmount" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_businessId_clientRequestId_key" ON "Transaction"("businessId", "clientRequestId");
