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

// Фиксированный поиск hh.ru БЕЗ ключевых слов: персональная релевантность
// залогиненного профиля + фильтры «удалённо · полная занятость ·
// «Программист, разработчик» (professional_role=96) · трудовой договор
// (label=accept_labor_contract) · за неделю».
// items_on_page=100 — только значения из UI hh.ru (20/50/100).
export const HH_SEARCH_BASE =
  "https://hh.ru/search/vacancy?text=&salary=&professional_role=96&ored_clusters=true" +
  "&enable_snippets=true&search_period=7&employment_form=FULL&work_format=REMOTE" +
  "&items_on_page=100&label=accept_labor_contract";

/** Как подписываем фильтры в /status и сообщениях. */
export const HH_FILTERS_LABEL =
  "удалённо · полная занятость · «Программист, разработчик» · трудовой договор · за неделю";

/** Карточек на странице выдачи (items_on_page в HH_SEARCH_BASE). */
export const HH_CARDS_PER_PAGE = 100;

/** Сколько страниц сканировать за один /next (дефолт, настраивается /pages). */
export const DEFAULT_MAX_PAGES = 2;

// Воркфлоу: бот не гоняет периодические циклы, вакансии приходят только
// по явной команде /next [N] — пока пользователь не обработал старые, новых нет.
export const NEXT_DEFAULT = 5; // сколько новых прислать по умолчанию

// /list — просмотренные (Seen), но не отмеченные «не интересует»
export const LIST_DEFAULT = 10; // сколько показать по умолчанию
export const LIST_MAX = 50; // потолок на один запрос

/** Локальная дата (ТЗ сервера, MSK) в формате YYYY-MM-DD.
 *  По ней определяем «первый запрос за день» → сброс на первую страницу. */
export function dayKey(d: Date = new Date()): string {
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
