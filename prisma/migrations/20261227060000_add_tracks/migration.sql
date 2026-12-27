-- CreateEnum
CREATE TYPE "Track" AS ENUM ('INTERNSHIP', 'FULL_TIME');

-- AlterTable
ALTER TABLE "Application" ADD COLUMN     "track" "Track" NOT NULL DEFAULT 'INTERNSHIP';

-- AlterTable
ALTER TABLE "JobBoard" ADD COLUMN     "lastNewGradCount" INTEGER;

-- AlterTable
ALTER TABLE "Listing" ADD COLUMN     "minYears" INTEGER,
ADD COLUMN     "payHourly" DOUBLE PRECISION,
ADD COLUMN     "track" "Track" NOT NULL DEFAULT 'INTERNSHIP';

-- CreateIndex
CREATE INDEX "Listing_track_likelyClosed_idx" ON "Listing"("track", "likelyClosed");

-- New-grad roles already in the catalog were ruled out as internships. Same test
-- as trackOf() in lib/tracks.ts, so they turn up on the side they belong to.
UPDATE "Listing" SET "track" = 'FULL_TIME', "scoringConfigHash" = NULL
WHERE "title" ~* '\ynew[-\s]+((college|university)[-\s]+)?grad(uate)?s?\y|\y(college|university|campus|recent)[-\s]+(grad(uate)?s?|hires?)\y|\yncg\y|\yearly[-\s]+(in[-\s]+)?career\y|\yentry[-\s]+level\y'
  AND "title" !~* '\y(intern|interns|internship|internships|co-?op)\y';

UPDATE "Application" SET "track" = 'FULL_TIME'
FROM "Listing" WHERE "Application"."listingId" = "Listing"."id" AND "Listing"."track" = 'FULL_TIME';
