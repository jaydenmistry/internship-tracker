-- AlterTable
ALTER TABLE "Listing" ADD COLUMN     "queuedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Resume" ADD COLUMN     "file" BYTEA,
ADD COLUMN     "track" "Track";
