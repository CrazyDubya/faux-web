/**
 * FauxBank Type Definitions
 *
 * `core` holds the primitives every domain builds on — account identifiers,
 * amounts, transactions and errors. The remaining modules layer specific
 * banking domains on top and import from `core` directly, so this barrel can
 * re-export all of them without creating an import cycle.
 */

export * from './core';
export * from './customers';
export * from './cards';
export * from './transfers';
export * from './loans';
export * from './fx';
export * from './regulatory';
export * from './operations';
