---
name: typescript-best-practices
description: TypeScript best practices. Use when reading or editing any .ts or .tsx file.
disable-model-invocation: true
license: MIT
metadata:
  upstream: https://github.com/cursor/plugins/blob/99b609a72323b70204eab407c622f436e858e112/pstack/skills/typescript-best-practices/SKILL.md
  adaptation: Pruned to judgment calls not enforced by dashboard/tsconfig.json or dashboard/eslint.config.js.
---

# TypeScript best practices

When available, first read `$HOME/ai/skills/principle-type-system-discipline/SKILL.md` and `$HOME/ai/skills/principle-boundary-discipline/SKILL.md`. Otherwise follow these rules:

- **Discriminated unions:** model variants with one literal discriminant (`kind`) so impossible states cannot be represented. Avoid optional-field bags.
- **Branded types:** brand primitives (`& { readonly __brand: "X" }`) only when raw values can be confused; issue brands from verifying type guards, never unchecked assertions.
- **Constructive, simplest total types:** keep `T[]` while operations stay total; strengthen to `[T, ...T[]]` or `[T, T][]` when a loose type forces casts or "never happens" throws.
- **Boundary validation:** parse external data once at the boundary into named domain types and trust them inside; stop `Record<string, unknown>` at the boundary.
- **Narrowing & assertions:** prefer discriminant switch, `in`, `typeof`/`instanceof`, honest verifying `isX`/`hasX` type guards, and `satisfies` over `as` casts. Permit `as const` for literal preservation.
- **Derived types:** use `Pick`, `Omit`, `Parameters`, `ReturnType`, `Awaited`, and `typeof` before declaring duplicate interfaces.
- **Object args:** use object parameters for multi-argument APIs outside hot loops (renders, tokenizers, parsers).
- **Real tests:** run real framework primitives and builds; mock only what cannot run locally.
