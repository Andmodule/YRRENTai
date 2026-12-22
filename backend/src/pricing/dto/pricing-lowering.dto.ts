import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { addDays, loweringProblem } from '../lowering.util';

/** A real calendar day (2026-02-30 is refused, not moved to March). */
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && addDays(v, 0) === v, 'Нет такого дня');

const int = z.coerce.number().int();

const ladderStep = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('days'), days: int, pct: int }).strict(),
  z.object({ kind: z.literal('hour'), hour: int, pct: int }).strict(),
]);

export const loweringSettingsSchema = z
  .object({
    lead: z
      .object({
        mode: z.enum(['off', 'ladder', 'smooth']),
        ladder: z.array(ladderStep).max(20),
        smooth: z.object({ startDays: int, maxPct: int }).strict(),
      })
      .strict(),
    occupancy: z
      .object({
        mode: z.enum(['off', 'pacing', 'month']),
        pacing: z
          .object({
            windows: z.array(z.object({ fromDay: int, toDay: int, targetPct: int }).strict()).max(20),
            stepPoints: int,
            stepPct: int,
            maxDownPct: int,
            maxUpPct: int,
          })
          .strict(),
        month: z.object({ daysBefore: int, tiers: z.array(z.object({ unsoldPct: int, pct: int }).strict()).max(20) }).strict(),
      })
      .strict(),
    gap: z.object({ enabled: z.boolean(), maxNights: int, pct: int }).strict(),
    limits: z
      .object({ maxDiscountPct: int, maxRaisePct: int, checkInHour: int, countAirbnbDeals: z.boolean(), horizonDays: int })
      .strict(),
  })
  .strict()
  .superRefine((v, ctx) => {
    // Ranges, duplicate steps, overlapping windows: the same check the service makes.
    const problem = loweringProblem(v);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

export const loweringSaveSchema = z.object({ enabled: z.boolean(), settings: loweringSettingsSchema }).strict();
export class LoweringSaveDto extends createZodDto(loweringSaveSchema) {}

/** «Как будет»: the local day and hour to show the plan for. */
export const loweringAtSchema = z
  .object({
    day: ymd.optional(),
    hour: z.coerce.number().int().min(0).max(23).optional(),
  })
  .strict();
export class LoweringAtDto extends createZodDto(loweringAtSchema) {}

export const loweringPreviewSchema = z
  .object({
    settings: loweringSettingsSchema,
    at: z.object({ day: ymd, hour: z.coerce.number().int().min(0).max(23) }).strict().optional(),
  })
  .strict();
export class LoweringPreviewDto extends createZodDto(loweringPreviewSchema) {}
