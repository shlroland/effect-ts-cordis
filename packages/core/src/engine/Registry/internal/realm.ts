export type RealmLabel = string | symbol

export const DefaultRealm: unique symbol = Symbol.for("effect-ts-cordis/Registry/DefaultRealm")

export const resolveRealm = (realm?: RealmLabel): RealmLabel => realm ?? DefaultRealm
