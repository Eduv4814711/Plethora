import { z } from "zod";
import { isValidExceptionPeriodValue } from "./exception-period.js";

const periodValueSchema = z
  .string()
  .refine(isValidExceptionPeriodValue, "Invalid period date");

export const listExceptionsQuerySchema = z.object({
  status: z
    .enum(["OPEN", "UNDER_REVIEW", "APPROVED", "REJECTED", "RESOLVED"])
    .optional(),
  severity: z.enum(["CRITICAL", "MEDIUM", "LOW"]).optional(),
  exceptionType: z.string().optional(),
  siteId: z.string().optional(),
  employeeId: z.string().optional(),
  periodStart: periodValueSchema.optional(),
  periodEnd: periodValueSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

export const exceptionAnalyticsQuerySchema = z.object({
  periodStart: periodValueSchema.optional(),
  periodEnd: periodValueSchema.optional(),
});

export const reviewExceptionBodySchema = z.object({
  action: z.enum(["approve", "reject", "resolve", "under_review", "mark_absent"]),
  reviewNote: z.string().max(2000).optional(),
  obNumber: z.string().max(100).optional(),
  resolvedClockIn: z.string().datetime().optional(),
  resolvedClockOut: z.string().datetime().optional(),
  overtimeApproved: z.boolean().optional(),
});

export const detectExceptionsBodySchema = z.object({
  siteId: z.string().optional(),
  lookbackHours: z.number().int().min(1).max(168).optional().default(48),
  graceMinutes: z.number().int().min(0).max(120).optional().default(15),
});
