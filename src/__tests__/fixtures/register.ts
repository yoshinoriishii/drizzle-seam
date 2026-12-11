import type * as schema from "./schema.js"

declare module "../../index.js" {
  interface Register {
    schema: typeof schema
  }
}
