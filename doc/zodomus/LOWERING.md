# «Цены → Снижение цены»

Каждый час цена свободных ночей пилотных объектов меняется от стандартной (базовой) цены:

- **ближе к заезду** - лесенка (за N дней, затем по часам дня заезда, ступени складываются) или плавное снижение по часам до часа заезда;
- **по заполненности** - план продаж по окнам дней вперёд (отстаём - вниз, опережаем - вверх) или проверка месяца (как просил менеджер);
- **одиночные ночи** - короткий промежуток между бронями;
- **ограничения** - общая скидка, наибольшее повышение, минимальная цена объекта; скидки Airbnb «последняя минута» и «раннее бронирование» учитываются в общем пределе.

Снижение к заезду и скидка на одиночную ночь не складываются (берётся большее), поправка по заполненности добавляется.
Расчёт - `backend/src/pricing/lowering.util.ts`, запуск и отправка - `pricing-lowering.service.ts`.

## Куда уходит

- Booking - как «Отправить в Booking» (`runPricesAuto`): только ночи, у которых процент изменился. Ночи, которые Booking не принял, не сохраняются и уходят снова через час.
- Airbnb - через собственную цену Airbnb (`ZODOMUS_AIRBNB_PRICE_FROM_BASE=true`). Если она выключена, Airbnb берёт цену от Booking.
- Пока снижение реально отправляет цены, «Автоцены» не отправляют ничего и их поправки не применяются (чтобы скидки не сложились).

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

Выключение: выключатель на вкладке (цены вернутся к стандартным в течение минуты) или `ZODOMUS_PROMOTIONS_LOWERING_DRY_RUN=true`
(тогда сохранённые проценты просто перестают применяться; при следующей отправке цены будут стандартными).

Откат таблиц: `DROP TABLE IF EXISTS "pricing_lowering_runs", "property_lowering_prices", "pricing_lowering_settings";`
