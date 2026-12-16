-- CreateEnum
CREATE TYPE "RecurringExecutionStatus" AS ENUM ('PENDING', 'APPROVED', 'SKIPPED');

-- AlterTable: new occurrences wait for approval.
ALTER TABLE "recurring_executions" ADD COLUMN     "decidedAt" TIMESTAMP(3),
ADD COLUMN     "status" "RecurringExecutionStatus" NOT NULL DEFAULT 'PENDING';

-- Occurrences generated before this change already created their transaction.
UPDATE "recurring_executions" SET "status" = 'APPROVED', "decidedAt" = "createdAt";

-- CreateIndex
CREATE INDEX "recurring_executions_status_idx" ON "recurring_executions"("status");
