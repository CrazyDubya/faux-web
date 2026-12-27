import { zValidator as baseValidator } from '@hono/zod-validator';
import type { ValidationTargets } from 'hono';
import type { ZodType } from 'zod';
import { Errors, errorResponse } from '../utils/errors';

/**
 * Validate part of a request, answering a bad one in the same format as every
 * other error, with messages listed under the field at fault.
 */
export const zValidator = <T extends ZodType, Target extends keyof ValidationTargets>(
  target: Target,
  schema: T
) =>
  baseValidator(target, schema, (result, c) => {
    if (result.success) return;
    const errors: Record<string, string[]> = {};
    for (const issue of result.error.issues) {
      (errors[issue.path.join('.') || target] ??= []).push(issue.message);
    }
    return errorResponse(c, Errors.validationError(errors));
  });
