-- AlterTable
ALTER TABLE "Company" ADD COLUMN     "sweTier" INTEGER,
ADD COLUMN     "sweTierKey" TEXT,
ADD COLUMN     "sweTierNote" TEXT;

-- AlterTable
ALTER TABLE "LlmAssessment" ADD COLUMN     "promptKey" TEXT;
