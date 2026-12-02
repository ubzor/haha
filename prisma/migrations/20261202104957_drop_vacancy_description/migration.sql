/*
  Warnings:

  - You are about to drop the column `description` on the `Vacancy` table. All the data in the column will be lost.

*/
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Vacancy" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "employer" TEXT NOT NULL,
    "salary" INTEGER,
    "experience" TEXT,
    "address" TEXT,
    "url" TEXT NOT NULL,
    "details" TEXT,
    "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_Vacancy" ("address", "details", "employer", "experience", "firstSeenAt", "id", "salary", "title", "updatedAt", "url") SELECT "address", "details", "employer", "experience", "firstSeenAt", "id", "salary", "title", "updatedAt", "url" FROM "Vacancy";
DROP TABLE "Vacancy";
ALTER TABLE "new_Vacancy" RENAME TO "Vacancy";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
