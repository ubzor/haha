import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "./generated/prisma/client.js";

/**
 * Prisma 7: URL базы не передаётся в PrismaClient, а задаётся драйвер-адаптером.
 * libsql — чистый JS (без нативной компиляции), локальный файл — /var/www/hh/prisma/hh.db.
 */
const DB_PATH = join(fileURLToPath(new URL("../prisma/hh.db", import.meta.url)));
const adapter = new PrismaLibSql({ url: `file:${DB_PATH}` });

/** Единое соединение с SQLite (Prisma) на процесс. */
export const prisma = new PrismaClient({ adapter });
