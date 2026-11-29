import { z } from 'zod';

export function input<const Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject(shape);
}

export function output<const Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject(shape);
}
