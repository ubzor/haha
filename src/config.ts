import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Переменная окружения ${name} не задана (заполните .env)`);
  return v;
}

export const TG_TOKEN = required("TG_TOKEN");
export const TG_OWNER_ID = Number(required("TG_OWNER_ID"));
// Белый список chat id: кому разрешено пользоваться ботом.
// Владелец (TG_OWNER_ID) должен входить в список — ему шлём алерты об ошибках.
export const TG_USER_IDS = [
  ...new Set(
    required("TG_USER_IDS")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0),
  ),
];
if (!TG_USER_IDS.includes(TG_OWNER_ID)) {
  throw new Error("TG_OWNER_ID должен входить в TG_USER_IDS");
}

// Каталог браузерных профилей Playwright (launchPersistentContext).
// Одна папка = один браузер = один залогиненный аккаунт hh.ru:
//   profiles/user1 — владелец, profiles/user2 — второй пользователь.
export const PROFILES_DIR = process.env.PROFILES_DIR
  ? resolve(process.env.PROFILES_DIR)
  : join(fileURLToPath(new URL("..", import.meta.url)), "profiles");

export interface SearchParams {
  query: string; // текст запроса
  area: string; // id региона hh.ru, "" = все
  salary: number; // мин. зарплата в рублях, 0 = без фильтра
  maxPages: number; // сколько страниц выдачи собирать
}

export const DEFAULT_SEARCH: SearchParams = {
  query: "Full Stack JS/TS",
  area: "",
  salary: 0,
  maxPages: 2,
};

// Воркфлоу: бот не гоняет периодические циклы, вакансии приходят только
// по явной команде /next [N] — пока пользователь не обработал старые, новых нет.
export const NEXT_DEFAULT = 5; // сколько новых прислать по умолчанию
