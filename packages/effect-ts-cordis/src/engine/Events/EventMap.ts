export interface EventMap {}

type CompatEventMap = EventMap

declare module "@etsc/core/event-map" {
  interface LegacyEventMap extends CompatEventMap {}
}
