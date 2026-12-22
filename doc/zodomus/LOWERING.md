# «Цены → Снижение цены»

Каждые полчаса (по местному времени объекта) цена свободных ночей пилотных объектов меняется от стандартной (базовой) цены:

- **ближе к заезду** - лесенка (за N дней, затем по часам дня заезда, ступени складываются) или плавное снижение по часам до часа заезда;
- **по заполненности** - план продаж по окнам дней вперёд (отстаём - вниз, опережаем - вверх) или проверка месяца (как просил менеджер);
- **одиночные ночи** - короткий промежуток между бронями;
- **ограничения** - общая скидка, наибольшее повышение, минимальная цена объекта. «Скидка» на ночь (оба канала) и скидки Airbnb «последняя минута» и «раннее бронирование» входят в общий предел: наше снижение на этом канале уменьшается. Акции самого Booking (Basic, last minute Booking) в предел не входят - Booking даёт их сверх нашей цены.
- **плавно** - ступенями по 5 % (если вся скидка меньше 10 % - по 1 %), чтобы цена ночи менялась несколько раз, а не каждый час (меньше запросов к Zodomus).

Снижение к заезду и скидка на одиночную ночь не складываются (берётся большее), поправка по заполненности добавляется.
Расчёт - `backend/src/pricing/lowering.util.ts`, запуск и отправка - `pricing-lowering.service.ts`.

## Куда уходит

- Booking - как «Отправить в Booking» (`runPricesAuto`): только ночи, у которых процент изменился. Раз в сутки с 03:00 по времени объекта (если не вышло - до 06:00) - сверка всех ночей с процентом: Zodomus пишет только разницу, так возвращается то, что сбила ручная отправка или сбой; Airbnb сообщается только о ночах, которые пришлось поправить. Ночи с поправками «Автоцен» сверяются сразу, как появятся (если все они не в ожидании).
- Ночь, которую Booking не принял или прочитал обратно иначе, сохраняет прежний процент Booking и уходит снова в следующий запуск; после 3 отказов того же процента подряд - раз в сутки. Новый процент ночи (новое решение, в том числе возврат к стандартной) уходит сразу. Ночь, о которой неизвестно, что стоит на Booking (отказ, прочитано иначе, не дошла очередь), уходит снова в следующие запуски, даже если её процент не менялся, пока Booking её не примет. В журнале такие ночи - «Booking пока не принял». Сохранение настроек на вкладке снимает ожидание. Часть для Airbnb Booking не ждёт никогда.
- Если до Zodomus не достучались вовсе (ошибка запроса или отказ по всем диапазонам) - это не отказ по ночам: объект ждёт 1 ч, потом 2 ч, потом 4 ч (часть для Airbnb при этом уходит). Отказ Booking по диапазону - отказ ночей этого диапазона, без паузы объекта.
- Airbnb - через собственную цену Airbnb (`ZODOMUS_AIRBNB_PRICE_FROM_BASE=true`). Если она выключена, Airbnb берёт цену от Booking.
- Пока снижение реально отправляет цены, «Автоцены» не отправляют ничего и их поправки не применяются (чтобы скидки не сложились); ночи с поправками «Автоцен» снижение забирает себе и отправляет по своей цене - у всех владельцев, в том числе без настроек снижения (у них - стандартная цена). Это общий переключатель сервера.
- Когда снижение больше не отправляет, «Автоцены» в боевом режиме забирают ночи, оставленные снижением, - но только у владельцев, у которых есть правило «Автоцен».
- Сохранённые настройки, которые перестали проходить проверку (например, ужесточили пределы), считаются выключенными: цены возвращаются к стандартным, на вкладке - предупреждение.

## Включение

1. SQL миграции `1779500000000-pricing-lowering` в консоли Neon (три новые таблицы, существующие не меняются):

```sql
CREATE TABLE IF NOT EXISTS "pricing_lowering_settings" (
  "ownerId" uuid NOT NULL,
  "enabled" boolean NOT NULL DEFAULT false,
  "settings" jsonb NOT NULL,
  "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  CONSTRAINT "PK_pricing_lowering_settings" PRIMARY KEY ("ownerId")
);
CREATE TABLE IF NOT EXISTS "property_lowering_prices" (
  "propertyId" uuid NOT NULL,
  "date" date NOT NULL,
  "pctBooking" smallint NOT NULL,
  "pctAirbnb" smallint NOT NULL,
  "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  CONSTRAINT "PK_property_lowering_prices" PRIMARY KEY ("propertyId", "date"),
  CONSTRAINT "FK_property_lowering_prices_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS "pricing_lowering_runs" (
  "id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "propertyId" uuid NOT NULL,
  "runAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  "dryRun" boolean NOT NULL,
  "planKey" varchar(64) NOT NULL,
  "nights" jsonb NOT NULL,
  "result" jsonb NOT NULL,
  CONSTRAINT "PK_pricing_lowering_runs" PRIMARY KEY ("id"),
  CONSTRAINT "FK_pricing_lowering_runs_property" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "IDX_pricing_lowering_runs_property_runAt" ON "pricing_lowering_runs" ("propertyId", "runAt");
```

2. Слияние в `main`, Render → Manual Deploy.
3. Показ менеджеру без отправки: `ZODOMUS_PROMOTIONS_LOWERING_ENABLED=true` (вкладка появится), `ZODOMUS_PROMOTIONS_LOWERING_DRY_RUN` не задавать (по умолчанию `true`).
4. Боевой режим - только по решению: `ZODOMUS_PROMOTIONS_LOWERING_DRY_RUN=false` и выключатель на вкладке. Нужны также `ZODOMUS_PROMOTIONS_DRY_RUN=false` и объект в `ZODOMUS_PROMOTIONS_PROPERTY_ALLOWLIST`.

Выключение - **сначала выключатель на вкладке** (цены вернутся к стандартным в течение минуты), потом при желании флаги.
Если сразу поставить `ZODOMUS_PROMOTIONS_LOWERING_DRY_RUN=true` (или выключить снижение флагом), сохранённые проценты перестают
применяться в RentAI, но на Booking и Airbnb сниженные цены остаются, пока эти ночи не отправят заново. При `DRY_RUN=true` вкладка показывает,
сколько таких ночей осталось (при `ENABLED=false` вкладки нет). Вернуть: снова боевой режим и выключатель на вкладке, или «Отправить в Booking»
на эти ночи, или «Автоцены» в боевом режиме (если у владельца есть их правило).

Известные ограничения:
- Список ночей «под вопросом» и счётчики отказов живут в памяти сервера: после перезапуска ночь, которая в момент перезапуска
  возвращалась к стандартной цене и не была подтверждена Booking, может остаться на Booking со сниженной ценой. Случай редкий
  (нужны отказ Booking и перезапуск в одно время). Проверка - «Отправить в Booking» на объект.
- Если Booking отказывает по всем ночам сразу, первые два раза это считается сбоем Zodomus (пауза 1 ч и 2 ч), с третьего - отказом ночей.

Откат таблиц: `DROP TABLE IF EXISTS "pricing_lowering_runs", "property_lowering_prices", "pricing_lowering_settings";`
