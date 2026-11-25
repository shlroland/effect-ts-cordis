/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/logger.spec.ts
 * Compat C2b — imported for skip matrix; unlock when surface lands.
 */
import { describe, test } from "bun:test"

describe("Logger", () => {
  test.skip("keeps the bounded buffer in place and chronological — no Cordis logger / exporter surface", () =>
    undefined)

  test.skip("disposes the exporter that registered the disposer — no Cordis logger / exporter surface", () => undefined)

  test.skip("uses fiber name when called from outside any service — no Cordis logger / exporter surface", () =>
    undefined)

  test.skip("honours explicit name argument — no Cordis logger / exporter surface", () => undefined)

  test.skip("honours intercept name — no Cordis logger / exporter surface", () => undefined)

  test.skip("uses service name when called from inside a Service method (regression) — no Cordis logger / exporter surface", () =>
    undefined)

  test.skip("still lets outer caller intercept override the service-derived name — no Cordis logger / exporter surface", () =>
    undefined)

  test.skip("uses the innermost service name and restores the outer service — no Cordis logger / exporter surface", () =>
    undefined)

  test.skip("uses service name when called from inside [Service.init] (unchanged behaviour) — no Cordis logger / exporter surface", () =>
    undefined)

  test.skip("logs an error whose errors array is empty — no Cordis logger / exporter surface", () => undefined)

  test.skip("flattens an aggregate error into its members — no Cordis logger / exporter surface", () => undefined)
})
