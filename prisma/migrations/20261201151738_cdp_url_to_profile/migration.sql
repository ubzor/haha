/*
  Warnings:

  - You are about to drop the column `cdpUrl` on the `User` table. All the data in the column will be lost.

*/
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_User" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "chatId" BIGINT NOT NULL,
    "username" TEXT,
    "firstName" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "query" TEXT NOT NULL DEFAULT 'Full Stack JS/TS',
    "area" TEXT NOT NULL DEFAULT '',
    "salary" INTEGER NOT NULL DEFAULT 0,
    "maxPages" INTEGER NOT NULL DEFAULT 2,
    "profile" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_User" ("active", "area", "chatId", "createdAt", "firstName", "id", "maxPages", "query", "salary", "updatedAt", "username") SELECT "active", "area", "chatId", "createdAt", "firstName", "id", "maxPages", "query", "salary", "updatedAt", "username" FROM "User";
DROP TABLE "User";
ALTER TABLE "new_User" RENAME TO "User";
CREATE UNIQUE INDEX "User_chatId_key" ON "User"("chatId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
