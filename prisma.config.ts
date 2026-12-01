import "dotenv/config";
import { defineConfig } from "prisma/config";

// Prisma 7: URL подключения живёт здесь, а не в schema.prisma.
export default defineConfig({
  schema: "prisma",
  datasource: {
    url: "file:./prisma/hh.db",
  },
});
